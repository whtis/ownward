// 站内多角色协作室（Room）全链路单测：
// 覆盖 3 棒接力（Spec → Dev → QA 只读 checkoutRef → 打回原址复用 Dev worktree → 放行交付卡）、
// 熔断保护（maxRejectLoops / maxAutoHops）、跨 scope 隔离、人类 @ 路由、单任务升级与 QA 全绿自动预发布开关。
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { WorkOptions, WorkTask } from "../dispatch.ts";
import { openDeliveryCard, useDeliveryDepsForTest } from "../delivery-actions.ts";
import { cfg } from "../util.ts";
import type { Role } from "../roles.ts";
import {
  handleRoomDecisionChoice,
  handoffRole,
  ingestRoomEvent,
  openRoom,
  postRoleUpdate,
  requestRoomDecision,
  sweepRoomTurns,
  updateRoomSettings,
  upgradeTaskToRoom,
  useRoomEngineDepsForTest,
} from "./engine.ts";
import { getRoom, isValidRoomId, readBlackboard, readTimeline } from "./store.ts";

function makeRole(over: Partial<Role> & { id: string; name: string }): Role {
  return {
    description: "",
    icon: "code",
    color: "#176FC1",
    projects: [],
    instructions: "",
    type: "project",
    parentRoleId: "",
    primaryProject: "",
    dirs: [],
    origin: "auto",
    history: [],
    status: "active",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    scope: "private",
    ...over,
  };
}

describe("Room 协作室引擎与黑板", () => {
  let root: string;
  let repoDir: string;
  let tasks: WorkTask[];
  let startCalls: { dir: string; prompt: string; opts: WorkOptions }[];
  let sendCalls: { taskId: string; text: string }[];
  let openedActions: any[];
  let notices: any[];
  let stageSpawns: any[];
  let roles: Role[];

  let prevLabs: any;
  beforeEach(() => {
    prevLabs = cfg.labs;
    cfg.labs = { rooms: true };
    root = mkdtempSync(join(tmpdir(), "ownward-rooms-test-"));
    repoDir = join(root, "repo-internal");
    mkdirSync(join(repoDir, ".git"), { recursive: true });
    mkdirSync(join(repoDir, "scripts"), { recursive: true });
    writeFileSync(join(repoDir, "scripts", "stage.sh"), "#!/bin/bash\nexit 0\n");

    tasks = [];
    startCalls = [];
    sendCalls = [];
    openedActions = [];
    notices = [];
    stageSpawns = [];

    roles = [
      makeRole({ id: "owner-demo", name: "demo Owner", primaryProject: "demo", dirs: [repoDir], scope: "private" }),
      makeRole({ id: "spec-pm", name: "产品经理", type: "lead", origin: "domain", dirs: [], scope: "private", description: "产品 UI 交互设计" }),
      makeRole({ id: "qa-verifier-private", name: "独立验收员（个人）", type: "lead", origin: "", dirs: [], scope: "private", description: "只读 QA 验收" }),
      makeRole({ id: "release-writer", name: "发布撰稿", type: "project", origin: "domain", dirs: [], scope: "private" }),
      makeRole({ id: "work-dev", name: "公司研发", primaryProject: "corp", dirs: ["/tmp/corp"], scope: "work" }),
    ];

    let seq = 0;
    useRoomEngineDepsForTest({
      dataRoot: root,
      roles: () => roles,
      tasks: () => tasks,
      startWork: async (dir, prompt, opts) => {
        seq++;
        startCalls.push({ dir, prompt, opts });
        const id = `20261205-t00${seq}`;
        const t: WorkTask = {
          id,
          project: "internal",
          projectDir: dir,
          cwd: join(root, `wt-${id}`),
          branch: opts.checkoutRef ? undefined : `ownward/${id}`,
          task: prompt,
          mode: "claude-bg",
          startedAt: new Date().toISOString(),
          status: "running",
          roleId: opts.role,
          roleScope: "private",
          commandId: `cmd-${seq}`,
          roomId: opts.roomId,
          roomSeat: opts.roomSeat,
        };
        mkdirSync(t.cwd, { recursive: true });
        tasks.push(t);
        return t;
      },
      sendToTask: async (taskId, text) => {
        sendCalls.push({ taskId, text });
        return { commandId: `cmd-send-${sendCalls.length}` };
      },
      sessionOf: (taskId) => ({ id: `sess-${taskId}` }),
      commands: () => [],
      commandReport: async () => ({ ok: true, report: "完成" }),
      gitHead: async () => ({
        branch: "ownward/20261205-t002",
        sha: "abcdef1234567890",
        dirty: 0,
        diffStat: "2 files changed, 40 insertions(+)",
        changedFiles: ["src/a.ts", "src/b.ts"],
      }),
      repoStatus: async () => ({
        branch: "ownward/20261205-t002",
        dirty: 0,
        ahead: 1,
        behind: 0,
        statusShort: "",
        diffStat: "2 files changed, 40 insertions(+)",
        recentLog: "abcdef1 feat: demo",
        isWorktree: true,
        gitOk: true,
        upstream: false,
        pr: null,
      }),
      recordNotice: (n: any) => { notices.push(n); return null; },
      log: () => {},
    });

    useDeliveryDepsForTest({
      dataRoot: root,
      task: (id) => tasks.find((t) => t.id === id),
      repoStatus: async (taskId) => {
        const t = tasks.find((x) => x.id === taskId);
        return {
          branch: t?.branch || "ownward/20261205-t002",
          dirty: 0,
          ahead: 1,
          behind: 0,
          statusShort: "",
          diffStat: "2 files changed, 40 insertions(+)",
          recentLog: "abcdef1 feat: demo",
          isWorktree: true,
          gitOk: true,
          upstream: false,
          pr: null,
        };
      },
      repoAct: async (_id, action) => (action === "pr" ? "https://github.com/example/repo/pull/99" : "ok"),
      spawnStage: (input) => {
        stageSpawns.push(input);
        input.onExit(0);
      },
      openAction: (a: any) => { openedActions.push(a); },
      recordNotice: (n: any) => { notices.push(n); return null; },
      log: () => {},
    });
  });

  afterEach(() => {
    cfg.labs = prevLabs;
    useRoomEngineDepsForTest(null);
    useDeliveryDepsForTest(null);
    rmSync(root, { recursive: true, force: true });
  });

  test("合法 roomId 校验拒绝路径穿越", () => {
    expect(isValidRoomId("rm-20261205-ab12cd")).toBe(true);
    expect(isValidRoomId("../etc/passwd")).toBe(false);
    expect(isValidRoomId("rm-bad")).toBe(false);
  });

  test("全链路：Spec 定稿 → 批准开工 → Dev 交棒 QA 只读 commit 检出 → QA 打回原址复用 Dev worktree → QA 通过挂交付卡", async () => {
    const room = await openRoom({
      title: "站内协作室 MVP",
      goal: "实现 3 棒受控协作闭环",
      repoDir,
      includeSpec: true,
      includeQa: true,
    });
    expect(room.stage).toBe("spec");
    expect(room.participants.map((p) => p.seat)).toEqual(["spec", "dev", "qa"]);
    expect(startCalls.length).toBe(1);
    const specTaskId = room.participants.find((p) => p.seat === "spec")!.taskId!;

    // 1. Spec 写黑板 spec.md 并挂出 approve_plan 决策卡
    postRoleUpdate(room.id, specTaskId, {
      summary: "已产出 UI 结构与 2 条验收清单",
      specMarkdown: "# Spec\n- AC-1: 顶栏阶段可见\n- AC-2: 请求坞一键放行",
    });
    const dec = await requestRoomDecision(room.id, specTaskId, { kind: "approve_plan", summary: "请确认 AC-1/AC-2" });
    expect(dec.actionId).toBe(`room-plan:${room.id}`);
    expect(readBlackboard(room.id, root).spec).toContain("AC-1");

    // 2. 人批准开工 → 启动 Dev worktree
    const planRes = await handleRoomDecisionChoice(room.id, "plan", "批准并转研发开工");
    expect(planRes.ok).toBe(true);
    const afterDevStart = getRoom(room.id, root)!;
    expect(afterDevStart.stage).toBe("dev");
    const devTaskId = afterDevStart.participants.find((p) => p.seat === "dev")!.taskId!;
    expect(devTaskId).toBeTruthy();

    // 3. Dev 写 devHandoff 并交棒给独立 QA → QA 收到 Dev 的精确 commitSha 做只读 detached 检出
    postRoleUpdate(room.id, devTaskId, {
      summary: "完成实现并通过单测",
      devHandoff: { summary: "实现协作室核心", verifyCmd: "bun test", verifyOk: true },
    });
    const toQa = await handoffRole(room.id, devTaskId, { to: "qa", summary: "请核验 AC-1 与 AC-2" });
    expect(toQa.room.stage).toBe("verify");
    const qaCall = startCalls.at(-1)!;
    expect(qaCall.opts.roomSeat).toBe("qa");
    expect(qaCall.opts.checkoutRef).toBe("abcdef1234567890");
    const qaTaskId = toQa.room.participants.find((p) => p.seat === "qa")!.taskId!;

    // 4. QA 越权写 devHandoff 必须报错
    expect(() => postRoleUpdate(room.id, qaTaskId, { summary: "越权", devHandoff: { summary: "hack" } })).toThrow("只有研发席位");

    // 5. QA 写 fail 报告并打回 Dev → 必须复用 Dev 原 taskId（sendToTask），不能新建 worktree，并记 Notice
    postRoleUpdate(room.id, qaTaskId, {
      summary: "AC-2 缺按钮禁用态",
      qaReport: {
        verdict: "fail",
        summary: "AC-2 未通过",
        checks: [{ id: "AC-2", title: "请求坞放行", status: "fail", evidence: "提交中按钮未禁用" }],
        rejectReasons: ["提交中按钮未禁用"],
      },
    });
    const startCountBeforeReject = startCalls.length;
    const rejectRes = await handoffRole(room.id, qaTaskId, { to: "dev", summary: "请补齐提交中禁用态" });
    expect(rejectRes.room.stage).toBe("dev");
    expect(rejectRes.room.budget.rejectLoops).toBe(1);
    expect(startCalls.length).toBe(startCountBeforeReject);
    expect(sendCalls.at(-1)?.taskId).toBe(devTaskId);
    expect(notices.some((n) => n.taskId === devTaskId && String(n.text).includes("打回"))).toBe(true);

    // 6. Dev 二次交棒 QA → QA 通过并交棒 deliver → 挂出交付放行卡（默认不自动上线）
    const toQa2 = await handoffRole(room.id, devTaskId, { to: "qa", summary: "已补齐禁用态" });
    const qaTaskId2 = toQa2.room.participants.find((p) => p.seat === "qa")!.taskId!;
    postRoleUpdate(room.id, qaTaskId2, {
      summary: "全部 AC 通过",
      qaReport: {
        verdict: "pass",
        summary: "AC-1 / AC-2 全绿",
        checks: [
          { id: "AC-1", title: "顶栏阶段", status: "pass", evidence: "ok" },
          { id: "AC-2", title: "请求坞", status: "pass", evidence: "ok" },
        ],
        rejectReasons: [],
      },
    });
    const delivered = await handoffRole(room.id, qaTaskId2, { to: "deliver", summary: "验收全绿，可放行上线" });
    expect(delivered.delivered).toBe(true);
    expect(delivered.room.stage).toBe("deliver");
    expect(delivered.room.status).toBe("ready_to_deliver");
    expect(stageSpawns.length).toBe(0);
    expect(openedActions.some((a) => a.id === `deliver:${devTaskId}` && a.options.includes("预发布并上线"))).toBe(true);
  });

  test("熔断保护：QA 打回超 maxRejectLoops 立即熔断并开裁决卡，人可放行继续", async () => {
    const room = await openRoom({
      title: "熔断验证",
      goal: "测试 QA 打回上限",
      repoDir,
      includeSpec: false,
      includeQa: true,
      maxRejectLoops: 1,
    });
    const devTaskId = room.participants.find((p) => p.seat === "dev")!.taskId!;
    const r1 = await handoffRole(room.id, devTaskId, { to: "qa", summary: "第 1 轮交测" });
    const qa1 = r1.room.participants.find((p) => p.seat === "qa")!.taskId!;
    // 第 1 次打回允许
    const rej1 = await handoffRole(room.id, qa1, { to: "dev", summary: "第 1 次打回" });
    expect(rej1.halted).toBeFalsy();
    // 第 2 轮交测后再打回触发熔断
    const r2 = await handoffRole(room.id, devTaskId, { to: "qa", summary: "第 2 轮交测" });
    const qa2 = r2.room.participants.find((p) => p.seat === "qa")!.taskId!;
    const rej2 = await handoffRole(room.id, qa2, { to: "dev", summary: "第 2 次打回" });
    expect(rej2.halted).toBe(true);
    expect(rej2.room.status).toBe("halted");
    expect(openedActions.some((a) => a.id === `room-halt:${room.id}`)).toBe(true);
    expect(readTimeline(room.id, { dataRoot: root }).some((e) => e.type === "system_halt")).toBe(true);

    // 人工放行继续 1 轮
    const resume = await handleRoomDecisionChoice(room.id, "halt", "放行继续 1 轮");
    expect(resume.ok).toBe(true);
    expect(getRoom(room.id, root)!.budget.maxRejectLoops).toBe(2);
  });

  test("严禁跨 work / private 范围交棒；同范围 @角色 可动态拉入只读协作者", async () => {
    const room = await openRoom({
      title: "范围隔离测试",
      goal: "验证 scope 边界",
      repoDir,
      includeSpec: false,
      includeQa: true,
    });
    const devTaskId = room.participants.find((p) => p.seat === "dev")!.taskId!;
    await expect(handoffRole(room.id, devTaskId, { to: "work-dev", summary: "跨范围拉人" })).rejects.toThrow("禁止跨范围交棒");

    // 标记当前席位空闲后，人在协作室按需 @release-writer
    updateRoomSettings(room.id, { status: "waiting_human" });
    const r = await ingestRoomEvent(room.id, {
      channel: { kind: "ownward-web" },
      actor: { kind: "human", name: "你" },
      text: "@release-writer 帮忙起草一篇发版简报",
      via: "web",
    });
    expect(r.room.participants.some((p) => p.roleId === "release-writer" && p.seat === "guest" && p.mode === "ro")).toBe(true);
  });

  test("单任务一键升级为协作室保留原 worktree，且开启 autoShipAfterQa 后 QA 全绿可自动预发布", async () => {
    const standalone: WorkTask = {
      id: "20261205-solo",
      project: "internal",
      projectDir: repoDir,
      cwd: join(root, "wt-solo"),
      branch: "ownward/20261205-solo",
      task: "独立修复一个小 bug",
      title: "独立修复小 bug",
      mode: "claude-bg",
      startedAt: new Date().toISOString(),
      status: "exited",
      exitCode: 0,
      roleId: "owner-demo",
      roleName: "demo Owner",
      roleScope: "private",
    };
    mkdirSync(standalone.cwd, { recursive: true });
    tasks.push(standalone);

    const upgraded = await upgradeTaskToRoom(standalone.id, { includeQa: true, autoShipAfterQa: true });
    expect(upgraded.sourceTaskId).toBe(standalone.id);
    expect(upgraded.autoShipAfterQa).toBe(true);
    expect(upgraded.participants.find((p) => p.seat === "dev")?.taskId).toBe(standalone.id);
    // 幂等
    expect((await upgradeTaskToRoom(standalone.id)).id).toBe(upgraded.id);

    // 交棒 QA 并全绿 → 命中房间级 autoShipAfterQa 开关，自动触发 stage --ship
    const rQa = await handoffRole(upgraded.id, standalone.id, { to: "qa", summary: "交测" });
    const qaTaskId = rQa.room.participants.find((p) => p.seat === "qa")!.taskId!;
    postRoleUpdate(upgraded.id, qaTaskId, {
      summary: "全绿通过",
      qaReport: { verdict: "pass", summary: "ok", checks: [], rejectReasons: [] },
    });
    const res = await handoffRole(upgraded.id, qaTaskId, { to: "deliver", summary: "全绿" });
    expect(res.delivered).toBe(true);
    expect(stageSpawns.length).toBe(1);
    expect(stageSpawns[0].ship).toBe(true);
    expect(getRoom(upgraded.id, root)!.status).toBe("done");
  });

  test("MCP 工具集按会话 kind 与实验室开关严格隔离注册且通过 Gemini Schema 校验", async () => {
    const { agentToolNamesFor } = await import("../agent-tool-registry.ts");
    const { cfg } = await import("../util.ts");
    const { registerRoomAgentTools } = await import("./tools.ts");
    registerRoomAgentTools();
    const prevLabs = cfg.labs;
    try {
      // 默认关闭：主助手不暴露协作室工具，但常规单任务交付工具保持可用
      cfg.labs = { rooms: false };
      const orgToolsOff = agentToolNamesFor("org-main");
      expect(orgToolsOff).not.toContain("open_room");
      expect(orgToolsOff).not.toContain("list_rooms");
      expect(orgToolsOff).not.toContain("upgrade_task_to_room");
      expect(agentToolNamesFor("task")).toContain("request_delivery");

      // 开启实验室「协作室」后：主助手恢复协作室工具，仍按 kind 严格隔离
      cfg.labs = { rooms: true };
      const orgTools = agentToolNamesFor("org-main");
      const memberTools = agentToolNamesFor("room-member");
      const taskTools = agentToolNamesFor("task");
      expect(orgTools).toContain("open_room");
      expect(orgTools).toContain("list_rooms");
      expect(orgTools).toContain("upgrade_task_to_room");
      expect(orgTools).not.toContain("room_handoff");
      expect(memberTools).toEqual(expect.arrayContaining(["room_read_board", "room_post", "room_handoff", "room_request_decision", "request_delivery"]));
      expect(memberTools).not.toContain("open_room");
      expect(taskTools).toContain("request_delivery");
      expect(taskTools).not.toContain("room_handoff");
    } finally {
      cfg.labs = prevLabs;
    }
  });

  test("回归：dev 调 request_delivery 提前置 ready_to_deliver 后，sweepRoomTurns 仍收口席位、补写最终答复并保留交付状态", async () => {
    let cmdTerminal = false;
    useRoomEngineDepsForTest({
      dataRoot: root,
      roles: () => roles,
      tasks: () => tasks,
      startWork: async (dir, prompt, opts) => {
        const id = "20261206-1juk";
        const t: WorkTask = {
          id,
          project: "internal",
          projectDir: dir,
          cwd: join(root, `wt-${id}`),
          branch: `ownward/${id}`,
          startHead: "0000base0000",
          task: prompt,
          mode: "agy-bg",
          startedAt: new Date().toISOString(),
          status: "running",
          roleId: opts.role,
          roleScope: "private",
          commandId: "cmd-1juk",
          roomId: opts.roomId,
          roomSeat: opts.roomSeat,
        };
        mkdirSync(t.cwd, { recursive: true });
        tasks.push(t);
        return t;
      },
      sessionOf: (taskId) => ({ id: taskId }),
      commands: () => [{
        commandId: "cmd-1juk",
        runId: "run-1juk",
        taskId: "20261206-1juk",
        sessionId: "20261206-1juk",
        providerId: "agy",
        kind: "start-run",
        inputHash: "h1",
        cursor: 10,
        terminal: cmdTerminal,
        createdAt: new Date().toISOString(),
      } as any],
      commandReport: async () => ({ ok: true, report: "### 核对结论\n已完成 40 个文件改造并通过验证。" }),
      gitHead: async (_cwd, baseSha) => ({
        branch: "ownward/20261206-1juk",
        sha: "150f0852abcd",
        baseSha,
        aheadCount: 1,
        dirty: 0,
        diffStat: "40 files changed, 603 insertions(+)",
        changedFiles: ["src/provider-catalog.ts"],
      }),
      recordNotice: (n: any) => { notices.push(n); return null; },
      log: () => {},
    });

    const room = await openRoom({
      title: "核对改动并移除默认档位",
      goal: "核对 worktree 并改造引擎档位",
      repoDir,
      includeQa: false,
    });
    const devTaskId = room.participants[0]!.taskId!;

    // 1. 运行中调用 request_delivery → room 进入 deliver / ready_to_deliver，此时 dev 仍在 running
    const card = await openDeliveryCard(devTaskId, { roomId: room.id, summary: "已通过验证" });
    expect(card.ok).toBe(true);
    const mid = getRoom(room.id, root)!;
    expect(mid.stage).toBe("deliver");
    expect(mid.status).toBe("ready_to_deliver");
    expect(mid.participants[0]!.status).toBe("running");

    // 2. 底层任务真正到达终态 → sweepRoomTurns 仍必须同步最终答复、黑板 dev-handoff、收口席位且保留 ready_to_deliver
    cmdTerminal = true;
    const touched = await sweepRoomTurns();
    expect(touched).toBe(1);

    const after = getRoom(room.id, root)!;
    expect(after.stage).toBe("deliver");
    expect(after.status).toBe("ready_to_deliver");
    expect(after.activeSeat).toBeNull();
    expect(after.participants[0]!.status).toBe("done");
    expect(after.participants[0]!.commitSha).toBe("150f0852abcd");

    const tl = readTimeline(room.id, { dataRoot: root });
    expect(tl.some((e) => e.type === "role_reply" && e.text.includes("核对结论"))).toBe(true);
    const bb = readBlackboard(room.id, root);
    expect(bb.devHandoff?.aheadCount).toBe(1);
    expect(bb.devHandoff?.changedFiles).toEqual(["src/provider-catalog.ts"]);
  });

  test("回归：缺 QA 角色时建房写提示且强制关闭 autoShipAfterQa；零提交时 devHandoff 不误报无关文件", async () => {
    roles = roles.filter((r) => r.id !== "qa-verifier-private");
    let capturedBaseSha: string | undefined;
    useRoomEngineDepsForTest({
      dataRoot: root,
      roles: () => roles,
      tasks: () => tasks,
      startWork: async (dir, prompt, opts) => {
        const id = "20261206-lj1h";
        const t: WorkTask = {
          id,
          project: "internal",
          projectDir: dir,
          cwd: join(root, `wt-${id}`),
          branch: `ownward/${id}`,
          startHead: "0dfe0899base",
          task: prompt,
          mode: "agy-bg",
          startedAt: new Date().toISOString(),
          status: "running",
          roleId: opts.role,
          roleScope: "private",
          commandId: "cmd-lj1h",
          roomId: opts.roomId,
          roomSeat: opts.roomSeat,
        };
        mkdirSync(t.cwd, { recursive: true });
        tasks.push(t);
        return t;
      },
      sendToTask: async () => ({ commandId: "cmd-lj1h-2" }),
      sessionOf: (taskId) => ({ id: taskId }),
      commands: () => [{
        commandId: "cmd-lj1h",
        runId: "run-lj1h",
        taskId: "20261206-lj1h",
        sessionId: "20261206-lj1h",
        providerId: "agy",
        kind: "start-run",
        inputHash: "h2",
        cursor: 5,
        terminal: true,
        createdAt: new Date().toISOString(),
      } as any],
      commandReport: async () => ({ ok: true, report: "已输出设计方案 docs/auto-update-design.md" }),
      gitHead: async (_cwd, baseSha) => {
        capturedBaseSha = baseSha;
        return { branch: "ownward/20261206-lj1h", sha: "0dfe0899base", baseSha, aheadCount: 0, dirty: 1, diffStat: "", changedFiles: [] };
      },
      recordNotice: (n: any) => { notices.push(n); return null; },
      log: () => {},
    });

    const room = await openRoom({
      title: "ownward主动提示更新",
      goal: "设计三端自动更新方案",
      repoDir,
      includeQa: true,
      autoShipAfterQa: true,
    });
    expect(room.participants.map((p) => p.seat)).toEqual(["dev"]);
    expect(room.autoShipAfterQa).toBe(false);
    expect(readTimeline(room.id, { dataRoot: root }).some((e) => e.type === "status_change" && e.text.includes("独立只读 QA"))).toBe(true);
    expect(() => updateRoomSettings(room.id, { autoShipAfterQa: true })).toThrow("尚未装配独立 QA");

    // 本轮结束：传入任务 startHead 基线，零提交不误写 changedFiles
    await sweepRoomTurns();
    expect(capturedBaseSha).toBe("0dfe0899base");
    const bb = readBlackboard(room.id, root);
    expect(bb.devHandoff?.aheadCount).toBe(0);
    expect(bb.devHandoff?.changedFiles).toEqual([]);
    expect(bb.devHandoff?.dirtyCount).toBe(1);

    // 标记完成与重新打开
    const doneRoom = updateRoomSettings(room.id, { status: "done" });
    expect(doneRoom.stage).toBe("done");
    expect(doneRoom.status).toBe("done");
    const reopened = updateRoomSettings(room.id, { status: "waiting_human" });
    expect(reopened.stage).toBe("dev");
    expect(reopened.status).toBe("waiting_human");

    // 归档保留原 updatedAt，收到新人类消息自动取消归档
    const beforeArchiveAt = reopened.updatedAt;
    const archivedRoom = updateRoomSettings(room.id, { archived: true });
    expect(archivedRoom.archived).toBe(true);
    expect(archivedRoom.archivedAt).toBeTruthy();
    expect(archivedRoom.updatedAt).toBe(beforeArchiveAt);
    const restoredRoom = updateRoomSettings(room.id, { archived: false });
    expect(restoredRoom.archived).toBeUndefined();
    expect(restoredRoom.updatedAt).toBe(beforeArchiveAt);
    updateRoomSettings(room.id, { archived: true });
    await ingestRoomEvent(room.id, { channel: { kind: "ownward-web" }, actor: { kind: "human", name: "你" }, text: "请继续完善", via: "web" });
    expect(getRoom(room.id, root)?.archived).toBeUndefined();
  });

  test("handleAgentMcp 真实鉴权路由：协作室席位按 room-member 暴露并可调用 room_* 与 request_delivery，普通 task 会话不可见", async () => {
    const isoRoot = mkdtempSync(join(tmpdir(), "ownward-room-mcp-"));
    try {
      const data = join(isoRoot, "data"), home = join(isoRoot, "home"), repo = join(isoRoot, "repo");
      mkdirSync(data, { recursive: true });
      mkdirSync(home, { recursive: true });
      mkdirSync(repo, { recursive: true });
      writeFileSync(join(repo, "README.md"), "# demo\n");
      for (const args of [
        ["init", "-q"],
        ["add", "README.md"],
        ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "core.hooksPath=/dev/null", "commit", "-qm", "init"],
      ]) {
        expect(Bun.spawnSync(["git", "-C", repo, ...args]).exitCode).toBe(0);
      }

      const script = `
        const { DATA, cfg } = await import("./src/util.ts");
        const { readFileSync } = await import("fs");
        cfg.labs = { rooms: true };
        const D = await import("./src/dispatch.ts");
        const RM = await import("./src/agent-mcp.ts");
        const { loadAgentTools } = await import("./src/agent-tool-registry.ts");
        const { agentToolsFile } = await import("./src/agent-tools.ts");
        const { createNewSessionService } = await import("./src/session-service.ts");
        const { saveRoom, writeBlackboardMarkdown, readBlackboard } = await import("./src/rooms/store.ts");

        await loadAgentTools();
        const now = new Date().toISOString();
        const roomId = "rm-20261211-mcp1";
        saveRoom({
          id: roomId,
          title: "MCP 鉴权测试室",
          goal: "验证 room-member 身份解析",
          scope: "",
          project: "repo",
          repoDir: ${JSON.stringify(repo)},
          stage: "dev",
          status: "running",
          deliveryPolicy: "gated",
          autoShipAfterQa: false,
          participants: [
            { seat: "dev", roleId: "owner-a", roleName: "研发", mode: "rw", status: "running", taskId: "task-room", branch: "ownward/task-room", worktreeDir: ${JSON.stringify(repo)} },
          ],
          activeSeat: "dev",
          activeRoleId: "owner-a",
          activeTaskId: "task-room",
          budget: { autoHops: 0, maxAutoHops: 6, rejectLoops: 0, maxRejectLoops: 2 },
          channels: [{ kind: "ownward-web" }],
          createdAt: now,
          updatedAt: now,
          createdBy: "human",
        }, DATA);
        writeBlackboardMarkdown(roomId, "brief", "# Brief\\nhello\\n", DATA);

        D.addTask({
          id: "task-room", roleId: "owner-a", roleScope: "", roleName: "研发",
          mode: "claude-bg", engine: true, project: "repo", projectDir: ${JSON.stringify(repo)}, cwd: ${JSON.stringify(repo)},
          branch: "ownward/task-room", task: "协作室研发", status: "running", startedAt: now,
          roomId, roomSeat: "dev",
        });
        D.addTask({
          id: "task-plain", roleId: "owner-a", roleScope: "", roleName: "研发",
          mode: "claude-bg", engine: true, project: "repo", projectDir: ${JSON.stringify(repo)}, cwd: ${JSON.stringify(repo)},
          task: "普通单任务", status: "running", startedAt: now,
        });
        D.addTask({
          id: "task-spoof", roleId: "owner-a", roleScope: "", roleName: "研发",
          mode: "claude-bg", engine: true, project: "repo", projectDir: ${JSON.stringify(repo)}, cwd: ${JSON.stringify(repo)},
          task: "无 roomId 伪造 grantKind", status: "running", startedAt: now,
        });

        const svc = createNewSessionService([${JSON.stringify(repo)}, DATA]);
        const sesRoom = await svc.create({ taskId: "task-room", providerId: "claude", cwd: ${JSON.stringify(repo)}, control: "ownward" }, { roots: [${JSON.stringify(repo)}], access: "workspace" });
        const sesPlain = await svc.create({ taskId: "task-plain", providerId: "claude", cwd: ${JSON.stringify(repo)}, control: "ownward" }, { roots: [${JSON.stringify(repo)}], access: "workspace" });
        const sesSpoof = await svc.create({ taskId: "task-spoof", providerId: "claude", cwd: ${JSON.stringify(repo)}, control: "ownward" }, { roots: [${JSON.stringify(repo)}], access: "workspace" });

        RM.grantAgentTools(sesRoom.id, DATA, false, { kind: "room-member" });
        RM.grantAgentTools(sesPlain.id, DATA, false, { kind: "task" });
        RM.grantAgentTools(sesSpoof.id, DATA, false, { kind: "room-member" });

        const tokOf = (sid) => JSON.parse(readFileSync(agentToolsFile(DATA, sid), "utf8")).token;
        async function rpc(token, method, params) {
          const r = await RM.handleAgentMcp(new Request("http://localhost/mcp/agent", {
            method: "POST",
            headers: { authorization: "Bearer " + token, "content-type": "application/json" },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
          }));
          return { status: r.status, body: await r.json() };
        }

        const roomList = await rpc(tokOf(sesRoom.id), "tools/list", {});
        const plainList = await rpc(tokOf(sesPlain.id), "tools/list", {});
        const spoofList = await rpc(tokOf(sesSpoof.id), "tools/list", {});

        const boardCall = await rpc(tokOf(sesRoom.id), "tools/call", { name: "room_read_board", arguments: {} });
        const postCall = await rpc(tokOf(sesRoom.id), "tools/call", {
          name: "room_post",
          arguments: { summary: "完成自测", dev_handoff: { summary: "已提交修改", verifyOk: true } },
        });
        const deliveryCall = await rpc(tokOf(sesRoom.id), "tools/call", {
          name: "request_delivery",
          arguments: { summary: "请求挂出交付放行卡" },
        });
        const plainRoomCall = await rpc(tokOf(sesPlain.id), "tools/call", { name: "room_read_board", arguments: { room_id: roomId } });

        console.log(JSON.stringify({
          roomTools: roomList.body.result.tools.map((t) => t.name),
          plainTools: plainList.body.result.tools.map((t) => t.name),
          spoofTools: spoofList.body.result.tools.map((t) => t.name),
          boardCall: JSON.parse(boardCall.body.result.content[0].text),
          postCall: JSON.parse(postCall.body.result.content[0].text),
          deliveryCall: JSON.parse(deliveryCall.body.result.content[0].text),
          plainRoomError: plainRoomCall.body.error,
          savedSummary: readBlackboard(roomId, DATA).devHandoff?.summary ?? null,
        }));
      `;

      const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("OWNWARD_")));
      const cwd = join(import.meta.dir, "..", "..");
      const proc = Bun.spawn([process.execPath, "-e", script], {
        cwd,
        env: { ...env, HOME: home, OWNWARD_DATA_ROOT: data, OWNWARD_CONFIG_ROOT: data, OWNWARD_SOURCE_ROOT: cwd },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
      expect(await proc.exited, stderr).toBe(0);
      const out = JSON.parse(stdout.trim().split("\n").at(-1)!);

      expect(out.roomTools).toEqual(expect.arrayContaining(["room_read_board", "room_post", "room_handoff", "room_request_decision", "request_delivery"]));
      expect(out.roomTools).not.toContain("open_room");
      expect(out.roomTools).not.toContain("delegate_task");

      expect(out.plainTools).not.toContain("room_read_board");
      expect(out.plainTools).not.toContain("room_post");
      expect(out.plainTools).not.toContain("room_handoff");
      expect(out.plainTools).not.toContain("room_request_decision");
      expect(out.plainTools).toContain("request_delivery");

      // 无 roomId 的任务即使授权文件写 room-member 也降级按普通 task 解析
      expect(out.spoofTools).not.toContain("room_read_board");
      expect(out.spoofTools).toContain("delegate_task");

      expect(out.boardCall.room.id).toBe("rm-20261211-mcp1");
      expect(out.postCall).toMatchObject({ ok: true, room_id: "rm-20261211-mcp1", updated_artifacts: ["dev-handoff"] });
      expect(out.savedSummary).toBe("已提交修改");
      expect(out.deliveryCall).toMatchObject({ ok: true });
      expect(out.plainRoomError?.code).toBe(-32602);
    } finally {
      rmSync(isoRoot, { recursive: true, force: true });
    }
  });
});

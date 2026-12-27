// 设置 → 实验室（Labs）与协作室入口门控 DOM 冒烟（happy-dom，在 web/ 目录独立执行）：
// 覆盖默认关闭 → 隐藏常规入口与引导页 → 在实验室开启并持久化 → 恢复全部入口与已有记录 → 再次关闭隐藏。
import { describe, expect, test } from "bun:test";
import { buildSettingsSchema } from "../../../src/config/schema.ts";
import { jsonRes, useDomHarness } from "../../test/dom-harness.ts";

const CONF_BASE = await Bun.file(new URL("../../../config.default.json", import.meta.url)).json();
const SCHEMA = buildSettingsSchema(CONF_BASE);
let roomsEnabled = false;
let digestSeq = 1;
let forceNextConflict = false;

const EXISTING_ROOM_ITEM = {
  id: "room:rm-20261206-kept01",
  kind: "task" as const,
  title: "历史保留的协作室任务",
  headline: "历史保留的协作室",
  who: { roleId: "owner-internal", roleName: "ownward Owner", project: "internal" },
  column: "needs-you" as const,
  reason: "等待你继续指示",
  pending: 0,
  nodes: [{ label: "研发", state: "waiting" as const }],
  conclusion: "保留的进展",
  lastAt: Date.now(),
  startedAt: "2026-12-06T10:00:00Z",
  links: { sessionId: "20261206-dev1" },
  seen: false,
  fresh: false,
  acts: ["open" as const, "seen" as const],
  room: { id: "rm-20261206-kept01", stage: "dev" as const, status: "waiting_human" as const, activeSeat: null, participantCount: 1, autoHops: 0, maxAutoHops: 6, devTaskId: "20261206-dev1" },
};

const NORMAL_TASK_ITEM = {
  id: "20261206-norm01",
  kind: "task" as const,
  title: "常规单任务：修复配置读取",
  headline: "修复配置读取",
  who: { roleId: "owner-internal", roleName: "ownward Owner", project: "internal" },
  column: "done" as const,
  reason: "",
  pending: 0,
  nodes: [{ label: "判断", state: "done" as const }, { label: "办理", state: "done" as const }],
  conclusion: "已修复并验证",
  lastAt: Date.now(),
  startedAt: "2026-12-06T11:00:00Z",
  links: { sessionId: "20261206-norm01" },
  seen: false,
  fresh: true,
  acts: ["open" as const, "seen" as const],
};

function currentConf() {
  return { ...CONF_BASE, labs: { ...(CONF_BASE.labs || {}), rooms: roomsEnabled } };
}

const { h, render, act, until, sleep, calls: requests } = useDomHarness({
  url: "http://127.0.0.1:4517/?tab=settings&item=labs",
  fetch: ({ path, method, body }) => {
    if (path === "/api/settings/schema" || path === "/api/config/schema") return SCHEMA;
    if (path === "/api/settings/effective" || path === "/api/config") {
      if (method === "POST") {
        if (forceNextConflict) {
          forceNextConflict = false;
          digestSeq++;
          return jsonRes({ error: { code: "STALE_DIGEST", message: "配置已变化，请刷新后重试" }, sourceDigest: `d-${digestSeq}` }, 409);
        }
        const patches = Array.isArray(body?.patches) ? body.patches : [];
        for (const p of patches) {
          if (p.path === "/labs/rooms" && p.op === "set") roomsEnabled = p.value === true;
        }
        digestSeq++;
        return {
          ok: true,
          applied: patches.length,
          restartRequired: false,
          snapshot: { schemaVersion: 4, sourceDigest: `d-${digestSeq}`, effective: currentConf(), override: { labs: { rooms: roomsEnabled } }, provenance: {} },
        };
      }
      return {
        schemaVersion: 4,
        sourceDigest: `d-${digestSeq}`,
        effective: currentConf(),
        override: { labs: { rooms: roomsEnabled } },
        provenance: {},
      };
    }
    if (path === "/api/settings/operations/current") return { operation: null };
    if (path === "/api/work/items") {
      const items = roomsEnabled ? [EXISTING_ROOM_ITEM, NORMAL_TASK_ITEM] : [NORMAL_TASK_ITEM];
      return { generatedAt: new Date().toISOString(), items, columns: {} };
    }
    if (path === "/api/assistant") return { mode: "session", messages: [], controls: [] };
    if (path === "/api/dev/deliver") {
      return {
        ok: true,
        taskId: "20261206-norm01",
        branch: "ownward/20261206-norm01",
        capability: { isGit: true, hasStageShip: true, hasRemoteOrigin: true, hasGhCli: true },
        jobs: [],
        roomId: null,
      };
    }
    if (path === "/api/dev/repo") return { branch: "ownward/20261206-norm01", ahead: 1, dirty: 0, gitOk: true, diffStat: "1 file changed, 3 insertions(+)" };
    if (path === "/api/rooms/rm-20261206-kept01") {
      if (!roomsEnabled) return jsonRes({ ok: false, errorCode: "LAB_DISABLED", msg: "协作室未开启" }, 403);
      return {
        ok: true,
        room: {
          id: "rm-20261206-kept01",
          title: "历史保留的协作室",
          goal: "重新开启后继续使用",
          scope: "private",
          project: "internal",
          repoDir: "/tmp/internal",
          stage: "dev",
          status: "waiting_human",
          deliveryPolicy: "gated",
          autoShipAfterQa: false,
          participants: [{ seat: "dev", roleId: "owner-internal", roleName: "ownward Owner", mode: "rw", status: "done", taskId: "20261206-dev1" }],
          activeSeat: null,
          budget: { autoHops: 0, maxAutoHops: 6, rejectLoops: 0, maxRejectLoops: 2 },
          createdAt: "2026-12-06T10:00:00Z",
          updatedAt: "2026-12-06T10:05:00Z",
          summary: "保留的进展",
        },
        timeline: [{ id: "ev-1", ts: "2026-12-06T10:05:00Z", type: "role_reply", actor: { kind: "role", name: "ownward Owner", seat: "dev" }, text: "恢复后的历史回复" }],
        blackboard: { brief: "", spec: "", devHandoff: null, qaReport: null },
        decisions: [],
        capability: { isGit: true, hasStageShip: true, hasRemoteOrigin: true, hasGhCli: true },
        deliveryJobs: [],
        devGit: { branch: "ownward/kept", ahead: 1, dirty: 0, gitOk: true },
        missingSeats: { qa: true, spec: true, qaRoleExists: false },
        availableRoles: [],
      };
    }
    return { ok: true };
  },
});

describe("实验室设置与协作室开关全链路 DOM 冒烟", () => {
  test("默认关闭 → 隐藏常规入口与引导页 → 开启恢复入口与已有记录 → 再次关闭隐藏", async () => {
    const { daemonState } = await import("../state.ts");
    const { setWorkItems } = await import("../state/work.ts");
    const { SettingsPage } = await import("./SettingsPage.tsx");
    const { AssistantView } = await import("../assistant/AssistantView.tsx");
    const { SidebarMatters } = await import("../work/SidebarMatters.tsx");
    const { ReportCard } = await import("../work/ReportCard.tsx");
    const { RoomPane } = await import("../rooms/RoomPane.tsx");

    // === 1. 默认关闭态 ===
    roomsEnabled = false;
    daemonState.value = { now: "2026-12-06T12:00:00Z", pid: 1, queue: 0, labs: { rooms: false } };
    setWorkItems({ generatedAt: "2026-12-06T12:00:00Z", items: [NORMAL_TASK_ITEM], columns: {} } as any);

    // 1a. 设置 → 实验室：默认未勾选
    const setRoot = document.createElement("div");
    document.body.appendChild(setRoot);
    await act(() => render(h(SettingsPage, {}), setRoot));
    await until(() => setRoot.querySelector('[data-field="/labs/rooms"] input[type="checkbox"]'));
    expect(setRoot.querySelector("#nx-set-title")?.textContent).toBe("实验室");
    const labRow = setRoot.querySelector('[data-field="/labs/rooms"]')!;
    const labCb = labRow.querySelector('input[type="checkbox"]') as HTMLInputElement;
    expect(labCb.checked).toBe(false);
    expect(labRow.textContent).toContain("协作室");
    expect(labRow.textContent).toContain("已关闭");
    expect(labRow.querySelector('[data-act="open-lab-rooms"]')).toBeNull();

    // 1b. 新建会话不显示协作室按钮，会话列表不显示协作室记录。
    const asRoot = document.createElement("div");
    document.body.appendChild(asRoot);
    await act(() => render(h("div", {}, h(AssistantView, { itemId: "assistant" }), h(SidebarMatters, {})), asRoot));
    await until(() => asRoot.querySelector('[data-act="choose-role"]') && asRoot.querySelector('[data-id="20261206-norm01"]'));
    expect(asRoot.querySelector('[data-act="new-room"]')).toBeNull();
    expect(asRoot.querySelector('[data-act="new-workflow"]')).toBeNull();
    expect(asRoot.querySelector('[data-room="true"]')).toBeNull();

    // 1c. 常规任务 ReportCard：正常展示常规交付按钮，隐藏「升为协作室」按钮
    const rcRoot = document.createElement("div");
    document.body.appendChild(rcRoot);
    const taskData = {
      item: { id: "20261206-norm01", branch: "ownward/20261206-norm01", status: "exited", exitCode: 0, final: "已完成" },
      report: "已完成",
      thread: null,
    } as any;
    await act(() => render(h(ReportCard, { item: NORMAL_TASK_ITEM as any, data: taskData, model: null, sessionId: "20261206-norm01" }), rcRoot));
    await until(() => rcRoot.querySelector('[data-act="deliver-ship"]'));
    expect(rcRoot.querySelector('[data-act="deliver-ship"]')).not.toBeNull();
    expect(rcRoot.querySelector('[data-act="deliver-pr"]')).not.toBeNull();
    expect(rcRoot.querySelector('[data-act="upgrade-room"]')).toBeNull();

    // 1d. 直接访问 RoomPane（new:room 与 room:<id>）：均展示未开启引导页，且零 /api/rooms 请求
    requests.length = 0;
    const newRmRoot = document.createElement("div");
    document.body.appendChild(newRmRoot);
    await act(() => render(h(RoomPane, { itemId: "new:room" }), newRmRoot));
    await act(async () => { await sleep(20); });
    expect(newRmRoot.querySelector('[data-lab-disabled="rooms"]')).not.toBeNull();
    expect(newRmRoot.textContent).toContain("协作室当前未开启");
    render(null, newRmRoot);

    const rmRoot = document.createElement("div");
    document.body.appendChild(rmRoot);
    await act(() => render(h(RoomPane, { itemId: "room:rm-20261206-kept01" }), rmRoot));
    await act(async () => { await sleep(30); });
    expect(rmRoot.querySelector('[data-lab-disabled="rooms"]')).not.toBeNull();
    expect(rmRoot.textContent).toContain("协作室当前未开启");
    expect(rmRoot.querySelector('[data-act="goto-labs"]')).not.toBeNull();
    expect(requests.some((r) => r.path.startsWith("/api/rooms"))).toBe(false);

    // === 2. 在设置 → 实验室开启「协作室」（含 409 STALE_DIGEST 自动重试验证） ===
    forceNextConflict = true;
    await act(async () => {
      labCb.checked = true;
      labCb.dispatchEvent(new Event("change", { bubbles: true }));
      await sleep(80);
    });
    await until(() => setRoot.querySelector('[data-field="/labs/rooms"][data-enabled="true"]'));
    expect(roomsEnabled).toBe(true);
    expect(daemonState.value?.labs?.rooms).toBe(true);
    expect(requests.filter((r) => r.method === "POST" && r.path === "/api/config").length).toBe(2);
    expect(setRoot.querySelector('[data-act="open-lab-rooms"]')).not.toBeNull();

    // 2a. 新建页恢复入口，已有记录只出现在侧栏。
    await until(() => asRoot.querySelector('[data-act="new-room"]'));
    expect(asRoot.querySelector('[data-act="new-workflow"]')?.textContent).toContain("需求箱");
    await until(() => asRoot.querySelector('[data-id="room:rm-20261206-kept01"]'));
    expect(asRoot.querySelector('[data-room="true"]')?.textContent).toContain("历史保留的协作室");
    expect(asRoot.querySelector(".nx-rm-wall-card")).toBeNull();

    // 2b. ReportCard 恢复「升为协作室」按钮
    await until(() => rcRoot.querySelector('[data-act="upgrade-room"]'));
    expect(rcRoot.querySelector('[data-act="upgrade-room"]')?.textContent).toContain("升为协作室");

    // 2c. RoomPane 恢复展示已有协作室详情与历史回复
    await until(() => rmRoot.textContent?.includes("恢复后的历史回复"));
    expect(rmRoot.querySelector('[data-lab-disabled="rooms"]')).toBeNull();

    // 2d. 外部热重载（SSE state 推送 labs.rooms=false）即时同步到 LabsSection 开关与常规入口
    await act(async () => {
      daemonState.value = { ...daemonState.value!, labs: { rooms: false } };
      await sleep(20);
    });
    expect(setRoot.querySelector('[data-field="/labs/rooms"]')?.getAttribute("data-enabled")).toBe("false");
    expect(asRoot.querySelector('[data-act="new-room"]')).toBeNull();
    expect(asRoot.querySelector('[data-room="true"]')).toBeNull();
    // 恢复为开启态，再走用户手动点击关闭
    await act(async () => {
      daemonState.value = { ...daemonState.value!, labs: { rooms: true } };
      await sleep(20);
    });
    expect(setRoot.querySelector('[data-field="/labs/rooms"]')?.getAttribute("data-enabled")).toBe("true");

    // === 3. 再次关闭「协作室」 ===
    const labCb2 = setRoot.querySelector('[data-field="/labs/rooms"] input[type="checkbox"]') as HTMLInputElement;
    await act(async () => {
      labCb2.checked = false;
      labCb2.dispatchEvent(new Event("change", { bubbles: true }));
      await sleep(50);
    });
    await until(() => setRoot.querySelector('[data-field="/labs/rooms"][data-enabled="false"]'));
    expect(roomsEnabled).toBe(false);
    expect(daemonState.value?.labs?.rooms).toBe(false);
    await until(() => !asRoot.querySelector('[data-act="new-room"]'));
    expect(asRoot.querySelector('[data-act="new-workflow"]')).toBeNull();
    expect(asRoot.querySelector('[data-room="true"]')).toBeNull();
    expect(rcRoot.querySelector('[data-act="upgrade-room"]')).toBeNull();
    await until(() => rmRoot.querySelector('[data-lab-disabled="rooms"]'));

    render(null, setRoot);
    render(null, asRoot);
    render(null, rcRoot);
    render(null, rmRoot);
  });
});

// 协作室（RoomPane）组件冒烟（happy-dom，由 verify.sh 在 web/ 目录下独立执行）。
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { Window } from "happy-dom";
import { h, render } from "preact";
import { paneKind } from "../new/route-kinds.ts";

let win: Window;
let origFetch: typeof fetch;
let daemonStateSig: { value: any } | null = null;
let prevState: any;

beforeEach(async () => {
  win = new Window({ url: "http://127.0.0.1:4517/?tab=work&item=room:rm-20261205-abc123" });
  Object.assign(globalThis, {
    window: win,
    document: win.document,
    navigator: win.navigator,
    HTMLElement: win.HTMLElement,
    HTMLInputElement: win.HTMLInputElement,
    HTMLTextAreaElement: win.HTMLTextAreaElement,
    HTMLSelectElement: win.HTMLSelectElement,
    Event: win.Event,
    KeyboardEvent: win.KeyboardEvent,
    location: win.location,
    history: win.history,
    localStorage: win.localStorage,
    matchMedia: win.matchMedia.bind(win),
    requestAnimationFrame: (fn: FrameRequestCallback) => setTimeout(() => fn(0), 0),
    cancelAnimationFrame: clearTimeout,
  });
  origFetch = globalThis.fetch;
  const { daemonState } = await import("../state.ts");
  daemonStateSig = daemonState;
  prevState = daemonState.value;
  daemonState.value = { now: "2026-12-06T00:00:00Z", pid: 1, queue: 0, labs: { rooms: true } };
});

afterEach(() => {
  if (daemonStateSig) daemonStateSig.value = prevState;
  globalThis.fetch = origFetch;
  win.close();
});

const tick = (ms = 25) => new Promise((r) => setTimeout(r, ms));

describe("RoomPane 协作室视图与新建页冒烟", () => {
  test("paneKind 正确路由 new:room 与 room:<id>", () => {
    expect(paneKind("new:room")).toBe("room");
    expect(paneKind("room:rm-20261205-abc123")).toBe("room");
  });

  test("渲染协作室详情：顶栏阶段、时间线、黑板抽屉、请求坞与一键上线按钮", async () => {
    const calls: string[] = [];
    globalThis.fetch = mock(async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url);
      calls.push(`${init?.method || "GET"} ${u}`);
      if (u.includes("/api/rooms/rm-20261205-abc123/deliver")) {
        return new Response(JSON.stringify({ ok: true, msg: "已启动预发布上线" }), { status: 200 });
      }
      if (u.includes("/api/rooms/rm-20261205-abc123")) {
        return new Response(JSON.stringify({
          ok: true,
          room: {
            id: "rm-20261205-abc123",
            title: "站内协作室联动",
            goal: "实现 3 棒协作与一键交付",
            scope: "private",
            project: "internal",
            repoDir: "/tmp/internal",
            stage: "deliver",
            status: "ready_to_deliver",
            deliveryPolicy: "gated",
            autoShipAfterQa: false,
            participants: [
              { seat: "dev", roleId: "owner-internal", roleName: "ownward Owner", mode: "rw", taskId: "20261205-d001", branch: "ownward/20261205-d001", status: "done" },
              { seat: "qa", roleId: "qa-verifier-private", roleName: "独立验收员（个人）", mode: "ro", taskId: "20261205-q001", status: "done" },
            ],
            activeSeat: null,
            budget: { autoHops: 2, maxAutoHops: 6, rejectLoops: 0, maxRejectLoops: 2 },
            createdAt: "2026-12-05T01:00:00.000Z",
            updatedAt: "2026-12-05T01:10:00.000Z",
          },
          timeline: [
            { id: "e1", ts: "2026-12-05T01:05:00.000Z", roomId: "rm-20261205-abc123", type: "handoff", actor: { kind: "role", name: "ownward Owner", seat: "dev" }, text: "交棒 → @独立验收员：已完成实现" },
          ],
          blackboard: {
            brief: "# 站内协作室联动",
            spec: "# Spec\n- AC-1: 展示黑板与交付按钮",
            devHandoff: { branch: "ownward/20261205-d001", commitSha: "12345678abcd", summary: "实现完成", changedFiles: ["src/rooms/engine.ts"], updatedAt: "2026-12-05T01:04:00.000Z", byRoleId: "owner-internal", taskId: "20261205-d001" },
            qaReport: { verdict: "pass", commitSha: "12345678abcd", summary: "验收全绿", checks: [{ id: "AC-1", title: "展示黑板", status: "pass", evidence: "已验证" }], rejectReasons: [], updatedAt: "2026-12-05T01:09:00.000Z", byRoleId: "qa-verifier-private" },
          },
          decisions: [],
          capability: { isGit: true, hasStageShip: true },
          deliveryJobs: [],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as any;

    const { RoomPane } = await import("./RoomPane.tsx");
    const root = document.createElement("div");
    document.body.appendChild(root);
    render(h(RoomPane, { itemId: "room:rm-20261205-abc123" }), root);
    await tick();

    expect(root.textContent).toContain("站内协作室联动");
    expect(root.textContent).toContain("ownward Owner");
    expect(root.textContent).toContain("独立验收员（个人）");
    expect(root.querySelector(".nx-rm-meta")?.textContent).toBe("待交付放行 · 2 席位");
    expect(root.querySelector(".nx-rm-hops")?.textContent).toBe("自动接力 2/6");

    // 打开黑板抽屉并核对 spec 内容
    const boardBtn = root.querySelector<HTMLButtonElement>('[data-act="toggle-board"]')!;
    boardBtn.click();
    await tick();
    expect(root.querySelector(".nx-rm-board")?.textContent).toContain("AC-1");

    // 点击一键预发布上线
    const shipBtn = root.querySelector<HTMLButtonElement>('[data-act="room-ship"]')!;
    shipBtn.click();
    await tick();
    expect(calls.some((c) => c.includes("POST /api/rooms/rm-20261205-abc123/deliver"))).toBe(true);
    render(null, root);
  });

  test("渲染新建协作室页：包含研发选择、QA 勾选与一键角色配置", async () => {
    globalThis.fetch = mock(async (url: string | URL | Request) => {
      const u = String(url);
      if (u.includes("/api/rooms/presets")) {
        return new Response(JSON.stringify({
          ok: true,
          scopes: ["work", "private"],
          qaRoles: [
            { scope: "work", roleId: "qa-verifier-work", exists: false, active: false },
            { scope: "private", roleId: "qa-verifier-private", exists: false, active: false },
          ],
          specRoles: [{ id: "spec-pm", name: "产品经理", scope: "work" }],
          devOwners: [{ id: "owner-internal", name: "ownward Owner", scope: "private", primaryProject: "internal", repoDir: "/tmp/internal", hasStageShip: true }],
          dormantCandidates: [{ id: "domain-biz-ops", name: "业务运营", scope: "work", description: "old" }],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true, rooms: [] }), { status: 200 });
    }) as any;

    const { RoomPane } = await import("./RoomPane.tsx");
    const root = document.createElement("div");
    document.body.appendChild(root);
    render(h(RoomPane, { itemId: "new:room" }), root);
    await tick();

    expect(root.textContent).toContain("新建协作室");
    expect(root.textContent).toContain("ownward Owner");
    expect(root.querySelector('[data-act="setup-qa-roles"]')).not.toBeNull();
    expect(root.textContent).toContain("归档冗余角色");
    render(null, root);
  });

  test("协作室底部拍板坞渲染交付选项与搁置按钮，点击选项提交 answer", async () => {
    const decidedBodies: unknown[] = [];
    globalThis.fetch = mock(async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url);
      if (u.includes("/api/decisions/") && init?.method === "POST") {
        const body = JSON.parse(String(init.body || "{}"));
        decidedBodies.push(body);
        return new Response(JSON.stringify({
          ok: true,
          decision: {
            id: "20261205-d001:action:deliver:20261205-d001",
            state: "decided",
            outcome: { by: "human", choice: body.choice, answer: body.answer, at: "2026-12-05T02:00:00.000Z", via: "web" },
          },
        }), { status: 200 });
      }
      if (u.includes("/api/rooms/rm-20261205-signoff")) {
        return new Response(JSON.stringify({
          ok: true,
          room: {
            id: "rm-20261205-signoff",
            title: "交付拍板验证",
            goal: "验证协作室交付放行卡",
            scope: "private",
            project: "internal",
            repoDir: "/tmp/internal",
            stage: "deliver",
            status: "ready_to_deliver",
            deliveryPolicy: "gated",
            autoShipAfterQa: false,
            participants: [
              { seat: "dev", roleId: "owner-internal", roleName: "ownward Owner", mode: "rw", taskId: "20261205-d001", branch: "ownward/20261205-d001", status: "done" },
            ],
            activeSeat: null,
            budget: { autoHops: 1, maxAutoHops: 6, rejectLoops: 0, maxRejectLoops: 2 },
            createdAt: "2026-12-05T01:00:00.000Z",
            updatedAt: "2026-12-05T01:10:00.000Z",
          },
          timeline: [],
          blackboard: { brief: "", spec: "" },
          decisions: [
            {
              id: "20261205-d001:action:deliver:20261205-d001",
              taskId: "20261205-d001",
              sessionId: "20261205-d001",
              requestId: "action:deliver:20261205-d001",
              kind: "signoff",
              subject: {
                toolName: "拍板",
                brief: "可交付放行：修复公开仓持续集成故障",
                question: "分支已就绪，可直接一键执行交付。",
                options: [{ label: "预发布并上线" }, { label: "仅放预发布" }, { label: "暂不发布" }],
              },
              policy: null,
              state: "pending",
              requestedAt: "2026-12-05T01:15:00.000Z",
              rememberLimit: "none",
              risky: false,
            },
          ],
          capability: { isGit: true, hasStageShip: true },
          deliveryJobs: [],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as any;

    const { RoomPane } = await import("./RoomPane.tsx");
    const root = document.createElement("div");
    document.body.appendChild(root);
    render(h(RoomPane, { itemId: "room:rm-20261205-signoff" }), root);
    await tick();

    expect(root.querySelector(".nx-rm-dock")?.textContent).toContain("需要你拍板：可交付放行：修复公开仓持续集成故障");
    expect(root.querySelector(".nx-rm-dock-why")?.textContent).toContain("分支已就绪");
    expect(root.querySelector('[data-act="deny"]')?.textContent).toContain("搁置");
    const optBtn = root.querySelector<HTMLButtonElement>('[data-act="option"][data-option="仅放预发布"]')!;
    expect(optBtn).not.toBeNull();
    optBtn.click();
    await tick();
    expect(decidedBodies[0]).toMatchObject({ choice: "answer", answer: "仅放预发布", via: "web" });
    render(null, root);
  });

  test("waiting_human 零提交脏工作区：展示下一步引导、Markdown 渲染、补齐 QA 入口并禁用预发布按钮", async () => {
    const settingsBodies: unknown[] = [];
    globalThis.fetch = mock(async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url);
      if (u.includes("/api/rooms/rm-20261206-fbc818/settings") && init?.method === "POST") {
        settingsBodies.push(JSON.parse(String(init.body || "{}")));
        return new Response(JSON.stringify({ ok: true, room: { id: "rm-20261206-fbc818" } }), { status: 200 });
      }
      if (u.includes("/api/rooms/rm-20261206-fbc818")) {
        return new Response(JSON.stringify({
          ok: true,
          room: {
            id: "rm-20261206-fbc818",
            title: "ownward主动提示更新",
            goal: "输出自动更新方案",
            scope: "private",
            project: "internal",
            repoDir: "/tmp/internal",
            stage: "dev",
            status: "waiting_human",
            deliveryPolicy: "gated",
            autoShipAfterQa: false,
            participants: [
              { seat: "dev", roleId: "owner-internal", roleName: "ownward Owner", mode: "rw", taskId: "20261206-lj1h", status: "done" },
            ],
            activeSeat: null,
            budget: { autoHops: 0, maxAutoHops: 6, rejectLoops: 0, maxRejectLoops: 2 },
            createdAt: "2026-12-06T10:03:33.000Z",
            updatedAt: "2026-12-06T10:08:11.000Z",
          },
          timeline: [
            {
              id: "e2",
              ts: "2026-12-06T10:08:11.000Z",
              roomId: "rm-20261206-fbc818",
              type: "role_reply",
              actor: { kind: "role", name: "ownward Owner", seat: "dev" },
              text: "### 方案概览\n已完成三端静默更新设计。",
              meta: { taskId: "20261206-lj1h", truncated: true },
            },
          ],
          blackboard: { brief: "# ownward主动提示更新", spec: "", devHandoff: null, qaReport: null },
          decisions: [],
          capability: { isGit: true, hasStageShip: true },
          deliveryJobs: [],
          devGit: { branch: "ownward/20261206-lj1h", ahead: 0, dirty: 1, gitOk: true },
          missingSeats: { qa: true, spec: true, qaRoleExists: false },
          availableRoles: [{ id: "domain-toolchain", name: "本机与工具链", seatHint: "guest" }],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as any;

    const { RoomPane } = await import("./RoomPane.tsx");
    const root = document.createElement("div");
    document.body.appendChild(root);
    render(h(RoomPane, { itemId: "room:rm-20261206-fbc818" }), root);
    await tick();

    // 引导条 + 脏文件提示 + 禁用预发布按钮（未提交不能直接预发布）
    expect(root.querySelector('[data-role="guidance"]')?.textContent).toContain("未提交改动");
    expect(root.textContent).toContain("1 未提交");
    expect(root.querySelector('[data-act="room-ship"]')).toBeNull();
    expect(root.querySelector('[data-act="room-pr"]')).not.toBeNull();
    // 时间线 Markdown 渲染 + 截断查看全文入口
    expect(root.querySelector(".nx-rm-ev-md .md-h3")?.textContent).toContain("方案概览");
    expect(root.textContent).toContain("查看完整答复 →");

    // 房间内直接补齐 QA 验收席位
    const qaBtn = root.querySelector<HTMLButtonElement>('[data-act="room-ensure-qa"]')!;
    expect(qaBtn).not.toBeNull();
    qaBtn.click();
    await tick();
    expect(settingsBodies[0]).toEqual({ ensureQa: true });
    render(null, root);
  });

  test("waiting_human 态若携带交付失败 lastError，页面必须渲染 danger 横幅展示失败原因", async () => {
    globalThis.fetch = mock(async (url: string | URL | Request) => {
      const u = String(url);
      if (u.includes("/api/rooms/rm-20261206-fail01")) {
        return new Response(JSON.stringify({
          ok: true,
          room: {
            id: "rm-20261206-fail01",
            title: "ownward主动提示更新",
            goal: "自动更新",
            scope: "private",
            project: "internal",
            repoDir: "/tmp/internal",
            stage: "deliver",
            status: "waiting_human",
            lastError: "预发布并上线 (stage --ship) 失败：ownward/20261206-lj1h 与最新 master 存在代码冲突（冲突文件：web/public/i18n-en.js）",
            deliveryPolicy: "gated",
            autoShipAfterQa: false,
            participants: [
              { seat: "dev", roleId: "owner-internal", roleName: "ownward Owner", mode: "rw", taskId: "20261206-lj1h", branch: "ownward/20261206-lj1h", status: "done" },
            ],
            activeSeat: null,
            budget: { autoHops: 0, maxAutoHops: 6, rejectLoops: 0, maxRejectLoops: 2 },
            createdAt: "2026-12-06T10:03:33.827Z",
            updatedAt: "2026-12-06T14:51:57.901Z",
          },
          timeline: [],
          blackboard: { brief: "", spec: "", devHandoff: null, qaReport: null },
          decisions: [],
          capability: { isGit: true, hasStageShip: true },
          deliveryJobs: [],
          devGit: { branch: "ownward/20261206-lj1h", ahead: 1, dirty: 0, gitOk: true },
          missingSeats: { qa: true, spec: true, qaRoleExists: false },
          availableRoles: [],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as any;

    const { RoomPane } = await import("./RoomPane.tsx");
    const root = document.createElement("div");
    document.body.appendChild(root);
    render(h(RoomPane, { itemId: "room:rm-20261206-fail01" }), root);
    await tick();

    const alert = root.querySelector('.nx-rm-banner[role="alert"][data-tone="danger"]');
    expect(alert).not.toBeNull();
    expect(alert?.textContent).toContain("冲突文件：web/public/i18n-en.js");
    // autoHops = 0 且非熔断时：顶栏不裸印 0/6，改为清晰的「状态 · N 席位」；设置抽屉内保留已用/上限读数
    expect(root.querySelector(".nx-rm-meta")?.textContent).toBe("等你指示 · 1 席位");
    expect(root.querySelector(".nx-rm-hops")).toBeNull();
    expect(root.querySelector(".nx-rm-head")?.textContent).not.toContain("0/6");
    root.querySelector<HTMLButtonElement>('[data-act="toggle-settings"]')!.click();
    await tick();
    expect(root.querySelector(".nx-rm-popover")?.textContent).toContain("自动接力已用 0/6 次（仅计 Agent 自动交棒）");
    render(null, root);
  });

  test("顶栏直接归档与恢复协作室：归档后留在当前页展示横幅与主恢复钮，待交付态禁归档", async () => {
    let archived = false;
    let status = "waiting_human";
    const archiveCalls: any[] = [];
    globalThis.fetch = mock(async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url);
      if (u.includes("/api/sessions/archive") && init?.method === "POST") {
        const body = JSON.parse(String(init.body || "{}"));
        archiveCalls.push(body);
        archived = body.restore !== true;
        return new Response(JSON.stringify({ ok: true, ids: body.ids }), { status: 200 });
      }
      if (u.includes("/api/sessions/archived")) {
        return new Response(JSON.stringify({ ok: true, archived: {}, roomsArchived: archived ? { "rm-20261209-arc99": Date.now() } : {} }), { status: 200 });
      }
      if (u.includes("/api/rooms/rm-20261209-arc99")) {
        return new Response(JSON.stringify({
          ok: true,
          room: {
            id: "rm-20261209-arc99",
            title: "协作室归档交互冒烟",
            goal: "验证顶栏归档与恢复",
            scope: "private",
            project: "internal",
            repoDir: "/tmp/internal",
            stage: status === "ready_to_deliver" ? "deliver" : "dev",
            status,
            archived,
            deliveryPolicy: "gated",
            autoShipAfterQa: false,
            participants: [
              { seat: "dev", roleId: "owner-internal", roleName: "ownward Owner", mode: "rw", taskId: "20261209-d99", status: "done" },
            ],
            activeSeat: null,
            budget: { autoHops: 0, maxAutoHops: 6, rejectLoops: 0, maxRejectLoops: 2 },
            createdAt: "2026-12-09T01:00:00.000Z",
            updatedAt: "2026-12-09T02:00:00.000Z",
          },
          timeline: [],
          blackboard: { brief: "", spec: "", devHandoff: null, qaReport: null },
          decisions: [],
          capability: { isGit: true, hasStageShip: true },
          deliveryJobs: [],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true, items: [], columns: { "needs-you": 0, running: 0, done: 0 }, generatedAt: "" }), { status: 200 });
    }) as any;

    const { RoomPane } = await import("./RoomPane.tsx");
    const root = document.createElement("div");
    document.body.appendChild(root);
    render(h(RoomPane, { itemId: "room:rm-20261209-arc99" }), root);
    await tick();

    // 1. waiting_human 态：顶栏归档按钮可用
    const archiveBtn = root.querySelector<HTMLButtonElement>('[data-act="room-archive"]')!;
    expect(archiveBtn).not.toBeNull();
    expect(archiveBtn.disabled).toBe(false);
    archiveBtn.click();
    await tick(40);
    expect(archiveCalls[0]).toEqual({ ids: ["room:rm-20261209-arc99"] });
    expect(root.querySelector(".nx-rw-archived.nx-rm-archived")).not.toBeNull();
    expect(root.querySelector('[data-act="room-restore"]')).not.toBeNull();

    // 2. 点击顶栏恢复按钮恢复到工作中
    root.querySelector<HTMLButtonElement>('[data-act="room-restore"]')!.click();
    await tick(40);
    expect(archiveCalls[1]).toEqual({ ids: ["room:rm-20261209-arc99"], restore: true });
    expect(root.querySelector(".nx-rw-archived.nx-rm-archived")).toBeNull();
    expect(root.querySelector('[data-act="room-archive"]')).not.toBeNull();

    // 3. ready_to_deliver 态：顶栏归档按钮禁用并给出清晰原因
    status = "ready_to_deliver";
    render(null, root);
    render(h(RoomPane, { itemId: "room:rm-20261209-arc99" }), root);
    await tick();
    const disabledBtn = root.querySelector<HTMLButtonElement>('[data-act="room-archive"]')!;
    expect(disabledBtn.disabled).toBe(true);
    expect(disabledBtn.title).toContain("待交付放行");
    render(null, root);
  });
});

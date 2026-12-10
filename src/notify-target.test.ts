import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  assistantCardRoute,
  extractWorkbenchRoute,
  normalizeInternalRoute,
  resolveNotifyTarget,
  roomRoute,
  routeFromAppLink,
  shiftCalendarRoute,
  taskRoute,
  todayDraftRoute,
} from "./notify-target.ts";
import { buildAssistantCardNotify, type AssistantMsg } from "./assistant.ts";
import { resolveDecisionNotifyTarget } from "./kernel/approval/service.ts";
import { readFeed } from "./feed.ts";
import { notify, resetNotifyCooldown } from "./notify.ts";
import { hasDesktopNotifier, markPresence, registerDesktopNotifier, resetPresence } from "./presence.ts";
import { cfg } from "./util.ts";

describe("notify-target：目标路由归一化与安全校验", () => {
  test("normalizeInternalRoute 只放行合法站内相对路由，拒绝协议相对路径与危险串", () => {
    expect(normalizeInternalRoute("/?tab=work&item=t-1")).toBe("/?tab=work&item=t-1");
    expect(normalizeInternalRoute("?tab=work&item=as%3Au1")).toBe("/?tab=work&item=as%3Au1");
    expect(normalizeInternalRoute("//evil.example/?tab=work")).toBeUndefined();
    expect(normalizeInternalRoute("javascript:alert(1)")).toBeUndefined();
    expect(normalizeInternalRoute("https://evil.example/?tab=work")).toBeUndefined();
    expect(normalizeInternalRoute("/?tab=work\nLocation: evil")).toBeUndefined();
    expect(normalizeInternalRoute("/api/state?tab=work")).toBeUndefined();
  });

  test("routeFromAppLink 解析全量 ownward:// 深链", () => {
    expect(routeFromAppLink("ownward://item/t-123?view=chat")).toBe("/?tab=work&item=t-123");
    expect(routeFromAppLink("ownward://item/t-123?view=process")).toBe("/?tab=work&item=t-123&drawer=process");
    expect(routeFromAppLink("ownward://item/as%3Au-9?view=chat")).toBe("/?tab=work&item=as%3Au-9");
    expect(routeFromAppLink("ownward://decision/t-123%3Areq-9")).toBe("/?tab=work&item=t-123");
    expect(routeFromAppLink("ownward://assistant?threadId=u-7")).toBe("/?tab=work&item=as%3Au-7");
    expect(routeFromAppLink("ownward://assistant")).toBe("/?tab=work&item=assistant");
    expect(routeFromAppLink("ownward://room/rm-42")).toBe("/?tab=work&item=room%3Arm-42");
    expect(routeFromAppLink("ownward://today?draft=job1%3A2026-12-07")).toBe("/?tab=today&draft=job1%3A2026-12-07");
    expect(routeFromAppLink("ownward://settings?item=notify")).toBe("/?tab=settings&item=notify");
  });

  test("extractWorkbenchRoute 从工作台 URL（含旧 session= / threadId= / 配置外网域名）抽出相对路由，外部链接返回 undefined", () => {
    expect(extractWorkbenchRoute("http://localhost:4517/?tab=work&item=t-1")).toBe("/?tab=work&item=t-1");
    expect(extractWorkbenchRoute("http://127.0.0.1:4519/?tab=tasks&session=t-2")).toBe("/?tab=work&item=t-2");
    expect(extractWorkbenchRoute("https://wb.example.com/?threadId=u-3", "https://wb.example.com/")).toBe("/?tab=work&item=as%3Au-3");
    expect(extractWorkbenchRoute("https://wb.example.com/?roomId=rm-9", "https://wb.example.com/")).toBe("/?tab=work&item=room%3Arm-9");
    expect(extractWorkbenchRoute("https://github.com/org/repo/pull/1", "https://wb.example.com/")).toBeUndefined();
    expect(extractWorkbenchRoute("https://meet.feishu.cn/?session=abc", "https://wb.example.com/")).toBeUndefined();
  });

  test("resolveNotifyTarget 优先级：显式 route > roomId > threadId > taskId > sessionId > link/actions", () => {
    expect(resolveNotifyTarget({ taskId: "t-1", roomId: "rm-2" }, "http://localhost:4517/")).toMatchObject({
      roomId: "rm-2",
      taskId: "t-1",
      route: roomRoute("rm-2"),
      link: "http://localhost:4517/?tab=work&item=room%3Arm-2",
    });
    expect(resolveNotifyTarget({ threadId: "u-9", taskId: "t-1" }, "http://localhost:4517/")).toMatchObject({
      threadId: "u-9",
      taskId: "t-1",
      route: assistantCardRoute("u-9"),
    });
    expect(resolveNotifyTarget({ taskId: "t-8" }, "http://localhost:4517/")).toMatchObject({
      taskId: "t-8",
      route: taskRoute("t-8"),
    });
    expect(resolveNotifyTarget({
      actions: [{ text: "打开工作台", url: "http://localhost:4517/?tab=today", primary: true }],
    }, "http://localhost:4517/")).toMatchObject({
      route: "/?tab=today",
      link: "http://localhost:4517/?tab=today",
    });
    expect(todayDraftRoute("daily", "2026-12-07")).toBe("/?tab=today&draft=daily%3A2026-12-07");
    expect(shiftCalendarRoute("job-1")).toBe("/?tab=today&todayView=calendar&item=job-1");
  });
});

describe("主助手事卡与审批目标定位", () => {
  test("buildAssistantCardNotify：多轮续聊准确归并回根 threadId，涵盖回复 / askUser / report", () => {
    const msgs: AssistantMsg[] = [
      { id: "u-root", role: "user", ts: "2026-12-07T09:00:00Z", text: "帮我排查登录" },
      { id: "a-1", role: "assistant", ts: "2026-12-07T09:01:00Z", replyTo: "u-root", text: "先确认范围" },
      { id: "u-2", role: "user", ts: "2026-12-07T09:02:00Z", threadId: "u-root", text: "只查线上" },
      {
        id: "a-ask",
        role: "assistant",
        ts: "2026-12-07T09:03:00Z",
        replyTo: "u-2",
        threadId: "u-root",
        text: "请确认选项",
        askUser: {
          id: "ask-1",
          modelInput: true,
          questions: [{ id: "q1", header: "环境", question: "查生产还是预发布？", options: [{ label: "生产", description: "生产环境" }, { label: "预发布", description: "预发布环境" }] }],
        },
      },
      {
        id: "a-rep",
        role: "assistant",
        ts: "2026-12-07T09:10:00Z",
        replyTo: "u-2",
        reportFor: "d-1",
        text: "已定位到 token 过期导致 401",
        report: { taskId: "20261207-t9", roleName: "后端 Owner", outcome: "done" },
      },
    ];
    const askN = buildAssistantCardNotify(msgs[3]!, msgs);
    expect(askN?.opts.threadId).toBe("u-root");
    expect(askN?.opts.route).toBe("/?tab=work&item=as%3Au-root");
    expect(askN?.opts.level).toBe("fyi");

    const repN = buildAssistantCardNotify(msgs[4]!, msgs);
    expect(repN?.opts.threadId).toBe("u-root");
    expect(repN?.opts.taskId).toBe("20261207-t9");
    expect(repN?.opts.route).toBe("/?tab=work&item=as%3Au-root");
  });

  test("resolveDecisionNotifyTarget：协作室拍板指向 room:<id>，普通审批指向 taskId", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "ownward-notify-dec-"));
    try {
      const roomDec = await resolveDecisionNotifyTarget({
        id: "t-1:action:room-plan:rm-88",
        taskId: "t-1",
        sessionId: "sess-1",
        actionId: "room-plan:rm-88",
      }, tmp);
      expect(roomDec).toMatchObject({
        roomId: "rm-88",
        taskId: "t-1",
        sessionId: "sess-1",
        itemId: "room:rm-88",
        route: "/?tab=work&item=room%3Arm-88",
        decisionId: "t-1:action:room-plan:rm-88",
      });

      const taskDec = await resolveDecisionNotifyTarget({
        id: "t-plain:req-5",
        taskId: "t-plain",
        sessionId: "sess-plain",
      }, tmp);
      expect(taskDec).toMatchObject({
        taskId: "t-plain",
        sessionId: "sess-plain",
        itemId: "t-plain",
        route: "/?tab=work&item=t-plain",
        decisionId: "t-plain:req-5",
      });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("notify() 持久化与 macOS 桌面端接管", () => {
  const prevMacos = cfg.notify.macos;
  const prevLark = cfg.notify.lark;

  afterEach(() => {
    cfg.notify.macos = prevMacos;
    cfg.notify.lark = prevLark;
    resetPresence();
    resetNotifyCooldown();
  });

  test("桌面 App 在线接管时，notify() 写入完整目标字段并置 desktopNotify=true；前台压制时不置 desktopNotify", async () => {
    cfg.notify.macos = true;
    cfg.notify.lark = false;
    resetPresence();
    resetNotifyCooldown();

    const unregister = registerDesktopNotifier();
    expect(hasDesktopNotifier()).toBe(true);
    try {
      const pushed = await notify("🔐 任务 [20261207-ab12] 等待审批\n允许 git push", {
        source: "dispatch",
        level: "fyi",
        key: "approval:20261207-ab12:req-1",
        taskId: "20261207-ab12",
        sessionId: "sess-ab12",
        decisionId: "20261207-ab12:req-1",
        force: true,
      });
      if (process.platform === "darwin") expect(pushed).toBe(true);
      const last = readFeed(5).at(-1)!;
      expect(last.id).toBeTruthy();
      expect(last.taskId).toBe("20261207-ab12");
      expect(last.sessionId).toBe("sess-ab12");
      expect(last.decisionId).toBe("20261207-ab12:req-1");
      expect(last.route).toBe("/?tab=work&item=20261207-ab12");
      if (process.platform === "darwin") {
        expect(last.desktopNotify).toBe(true);
        expect(last.channels).toContain("macos");
      }

      // 工作台在前台且非 force 时：策略压制横幅，feed 仍保留 route/threadId 但不置 desktopNotify
      markPresence("web", Date.now());
      const suppressed = await notify("💬 Ownward 已回复\n已查完日志", {
        source: "assistant",
        level: "fyi",
        threadId: "u-card-7",
      });
      expect(suppressed).toBe(false);
      const last2 = readFeed(5).at(-1)!;
      expect(last2.threadId).toBe("u-card-7");
      expect(last2.route).toBe("/?tab=work&item=as%3Au-card-7");
      expect(last2.desktopNotify).toBeUndefined();
    } finally {
      unregister();
      expect(hasDesktopNotifier()).toBe(false);
    }
  });
});

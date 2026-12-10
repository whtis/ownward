import { describe, expect, test } from "bun:test";
import { readFileSync } from "fs";
import {
  isWorkbenchActive,
  markPresence,
  presenceState,
  registerDesktopNotifier,
  hasDesktopNotifier,
  hasLocalDesktopNotifier,
  hasRemoteDesktopNotifier,
  resolveDesktopNotifyTargets,
  resetPresence,
  DEFAULT_ACTIVE_WINDOW_MS,
  DEFAULT_RECENT_CLIENT_WINDOW_MS,
} from "./presence.ts";

describe("工作台前台状态", () => {
  test("上报后进入前台态，过窗口自动过期（客户端失焦就不再上报）", () => {
    resetPresence();
    expect(isWorkbenchActive()).toBe(false);
    const t = Date.now();
    markPresence("web", t);
    expect(isWorkbenchActive(t + 1_000)).toBe(true);
    expect(isWorkbenchActive(t + DEFAULT_ACTIVE_WINDOW_MS + 1)).toBe(false);
    expect(presenceState(t + 1_000)).toMatchObject({ active: true, client: "web" });
    resetPresence();
  });

  test("macOS 桌面原生通知承载端随 SSE 生命周期登记与释放", () => {
    resetPresence();
    expect(hasDesktopNotifier()).toBe(false);
    const off1 = registerDesktopNotifier();
    const off2 = registerDesktopNotifier();
    expect(hasDesktopNotifier()).toBe(true);
    off1();
    expect(hasDesktopNotifier()).toBe(true);
    off2();
    expect(hasDesktopNotifier()).toBe(false);
  });

  test("本机 vs 远端 Mac 通知路由：远端连接不压制宿主机 osascript，多台 Mac 按 15min 近期活跃优先", () => {
    resetPresence();
    const baseNow = Date.now();
    // 1. 仅远端 Mac 在线：不压制宿主机 osascript 兜底，同时开启 desktopNotify
    const offRemote = registerDesktopNotifier({ clientId: "mac-remote", isLocal: false, label: "MacBook Air" });
    expect(hasDesktopNotifier()).toBe(true);
    expect(hasLocalDesktopNotifier()).toBe(false);
    expect(hasRemoteDesktopNotifier()).toBe(true);
    expect(resolveDesktopNotifyTargets(baseNow)).toEqual({
      desktopNotify: true,
      localFallbackOsascript: true,
    });

    // 2. 宿主机 Mac 也上线后：宿主机改由桌面 App 承接，不再跑 osascript
    const offLocal = registerDesktopNotifier({ clientId: "mac-host", isLocal: true, label: "Mac Studio" });
    expect(hasLocalDesktopNotifier()).toBe(true);
    // 两者均无近期活跃记录 → 广播给全部在线 Mac
    expect(resolveDesktopNotifyTargets(baseNow)).toEqual({
      desktopNotify: true,
      localFallbackOsascript: false,
    });

    // 3. 远端 Mac 3 分钟前活跃过，宿主机 10 分钟前活跃过 → 定向只推最活跃的远端 Mac
    markPresence("macos-desktop", baseNow - 10 * 60_000, "mac-host");
    markPresence("macos-desktop-remote", baseNow - 3 * 60_000, "mac-remote");
    expect(resolveDesktopNotifyTargets(baseNow)).toEqual({
      desktopNotify: true,
      localFallbackOsascript: false,
      targetClientIds: ["mac-remote"],
    });
    expect(presenceState(baseNow)).toMatchObject({ clientId: "mac-remote" });

    // 4. force 自测时绕过定向过滤，全部在线 Mac 均应收到
    expect(resolveDesktopNotifyTargets(baseNow, { force: true })).toEqual({
      desktopNotify: true,
      localFallbackOsascript: false,
    });

    // 5. 超过 15 分钟全部闲置 → 回退广播给全部在线 Mac
    expect(resolveDesktopNotifyTargets(baseNow + DEFAULT_RECENT_CLIENT_WINDOW_MS + 1_000)).toEqual({
      desktopNotify: true,
      localFallbackOsascript: false,
    });

    offLocal();
    offRemote();
    resetPresence();
  });
});

describe("前后端接线", () => {
  const app = readFileSync(new URL("../web/src/notify/notify.ts", import.meta.url), "utf8");
  const model = readFileSync(new URL("../web/src/notify/model.ts", import.meta.url), "utf8");
  const workbench = readFileSync(new URL("./workbench.ts", import.meta.url), "utf8");

  test("聚焦且最近有人操作才上报：锁屏/离开时不能算在场，否则飞书兜底失效", () => {
    expect(app).toContain("isPresent({ focused: document.hasFocus(), hidden: document.hidden, lastInteractionAt, now: Date.now() })");
    expect(model).toMatch(/focused && !p?\.?hidden|p\.focused && !p\.hidden/);
    expect(app).toContain('postJSON("/api/presence", presencePayload())');
    expect(app).toContain("setInterval(pingPresence, 30_000)");
  });

  test("服务端有对应路由", () => {
    expect(workbench).toContain('p === "/api/presence"');
    expect(workbench).toContain("markPresence");
  });
});

describe("压制规则的例外", () => {
  const read = (f: string) => readFileSync(new URL(f, import.meta.url), "utf8");

  test("会议提醒不受静默时段影响——错过这次就没有下次", () => {
    expect(read("./calendar.ts")).toContain("quietExempt: true");
  });

  test("手动自测强推，且如实回报有没有真发出去", () => {
    expect(read("./server.ts")).toContain("force: true");
    expect(read("./server.ts")).toContain("通道都没发出去");
    expect(read("./notify.ts")).toContain('notify(text, { source: "system", level: "act", force: true })');
  });

  test("同一任务的不同审批各推各的（冷却键带 requestId）", () => {
    // Runner 审批的横幅搬到了 ApprovalService：Decision id 就是 `${taskId}:${requestId}`
    expect(read("./kernel/approval/service.ts")).toContain("key: `approval:${d.id}`");
  });
});

describe("通知级别接线", () => {
  const read = (f: string) => readFileSync(new URL(f, import.meta.url), "utf8");

  test("任务跑完只留 feed/横幅并带目标路由，失败才进飞书并带上处理入口", () => {
    const daemon = read("./daemon.ts");
    expect(daemon).toContain('{ source: "dispatch", level: "fyi", key: `task-end:${t.id}`, ...targetMeta }');
    expect(daemon).toContain("key: `task-fail:${t.id}`");
    expect(daemon).toContain("打开任务");
  });

  test("会议提醒不再被 larkSkipSources 吞掉，且带入会按钮", () => {
    const cal = read("./calendar.ts");
    expect(cal).toContain('source: "calendar"');
    expect(cal).toContain('text: "入会"');
    expect(cal).not.toContain('{ source: "lark", link: m.meetingUrl');
  });

  test("飞书卡片没有按钮时不发空 action 元素（飞书会拒整张卡）", () => {
    expect(read("./lark-cards.ts")).toContain("...(actions.length ? [{ tag: \"action\", actions }] : [])");
  });
});

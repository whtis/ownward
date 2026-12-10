// 通知点击跳转冒烟（happy-dom）：
// 1. 页内通知卡点击具体会话 / 主助手事卡 / 协作室，均走站内 SPA 路由直达（不开 _blank）并关闭提示；
// 2. 浏览器原生 Notification（页面后台且已授权）点击后聚焦窗口并直达对应会话/事卡；
// 3. macOS 桌面壳环境（__ownwardDesktop）不重复发浏览器 Notification；window.__ownwardNavigate 可直接切路由并派发重聚焦事件。
import { afterAll, beforeAll, expect, test } from "bun:test";
import { Window } from "happy-dom";

const win = new Window({ url: "http://127.0.0.1:4517/?tab=today" });
const g = globalThis as any;
const KEYS = [
  "window", "document", "navigator", "location", "history", "localStorage", "sessionStorage",
  "HTMLElement", "Element", "Node", "Text", "Event", "MouseEvent", "CustomEvent", "PopStateEvent",
  "addEventListener", "removeEventListener", "dispatchEvent", "DocumentFragment", "SVGElement",
];
const saved: Record<string, unknown> = {};
let h: any, render: any, act: any;

class FakeNotification {
  static permission: NotificationPermission = "granted";
  static instances: FakeNotification[] = [];
  title: string;
  options: NotificationOptions;
  onclick: (() => void) | null = null;
  closed = false;
  constructor(title: string, options: NotificationOptions = {}) {
    this.title = title;
    this.options = options;
    FakeNotification.instances.push(this);
  }
  close() { this.closed = true; }
}

beforeAll(async () => {
  for (const k of KEYS) {
    saved[k] = g[k];
    const v = (win as any)[k];
    g[k] = typeof v === "function" && /^[a-z]/.test(k) ? v.bind(win) : v;
  }
  saved.Notification = g.Notification;
  g.Notification = FakeNotification;
  ({ h, render } = await import("preact"));
  ({ act } = await import("preact/test-utils"));
  (await import("../router.ts")).resetRouteForTests();
});

afterAll(() => {
  for (const k of Object.keys(saved)) g[k] = saved[k];
  win.close();
});

test("页内通知卡点击直达具体会话、主助手事卡与协作室；外部链接保持新开", async () => {
  const { NotifyHost } = await import("./NotifyHost.tsx");
  const { notifyToasts, pushNotify } = await import("./notify.ts");
  const { navigate, route } = await import("../router.ts");

  navigate({ tab: "today" });
  notifyToasts.value = [];
  const root = document.createElement("div");
  document.body.appendChild(root);
  try {
    await act(() => render(h(NotifyHost, {}), root));

    // 1. 任务审批通知 → 跳到具体会话
    await act(() => {
      pushNotify({
        id: "n-task",
        kind: "notify",
        source: "dispatch",
        text: "🔐 任务 [20261207-ab12] 等待审批\n允许运行测试",
        taskId: "20261207-ab12",
        route: "/?tab=work&item=20261207-ab12",
        ts: "2026-12-07T10:00:00Z",
      });
    });
    const link1 = root.querySelector<HTMLAnchorElement>(".nx-notify-body")!;
    expect(link1).not.toBeNull();
    expect(link1.getAttribute("target")).toBeNull();
    expect(link1.getAttribute("href")).toBe("?tab=work&item=20261207-ab12");
    await act(() => { link1.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 })); });
    expect(route.value).toMatchObject({ tab: "work", item: "20261207-ab12" });
    expect(notifyToasts.value.length).toBe(0);

    // 2. 主助手事卡回复通知 → 跳到主助手单卡专注视图 item=as:<threadId>
    await act(() => {
      pushNotify({
        id: "n-card",
        kind: "notify",
        source: "assistant",
        text: "❓ Ownward 需要你确认\n先做方案 A 还是方案 B？",
        threadId: "u-thread-9",
        route: "/?tab=work&item=as%3Au-thread-9",
        ts: "2026-12-07T10:01:00Z",
      });
    });
    const link2 = root.querySelector<HTMLAnchorElement>(".nx-notify-body")!;
    await act(() => { link2.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 })); });
    expect(route.value).toMatchObject({ tab: "work", item: "as:u-thread-9" });
    expect(notifyToasts.value.length).toBe(0);

    // 3. 协作室通知 → 跳到 room:<roomId>
    await act(() => {
      pushNotify({
        id: "n-room",
        kind: "notify",
        source: "room",
        text: "🗳 协作室待拍板 · 登录改造",
        roomId: "rm-42",
        ts: "2026-12-07T10:02:00Z",
      });
    });
    const link3 = root.querySelector<HTMLAnchorElement>(".nx-notify-body")!;
    await act(() => { link3.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 })); });
    expect(route.value).toMatchObject({ tab: "work", item: "room:rm-42" });

    // 4. 站外链接 → 保留 target="_blank"
    await act(() => {
      pushNotify({
        id: "n-ext",
        kind: "notify",
        source: "github",
        text: "PR #12 有新评论",
        link: "https://github.com/org/repo/pull/12",
        ts: "2026-12-07T10:03:00Z",
      });
    });
    const link4 = root.querySelector<HTMLAnchorElement>(".nx-notify-body")!;
    expect(link4.getAttribute("target")).toBe("_blank");
    expect(link4.getAttribute("href")).toBe("https://github.com/org/repo/pull/12");
  } finally {
    notifyToasts.value = [];
    render(null, root);
    root.remove();
  }
});

test("浏览器原生 Notification：后台时触发、点击聚焦并跳进事卡；桌面壳下不重复弹窗", async () => {
  const { notifyToasts, pushNotify } = await import("./notify.ts");
  const { navigate, route } = await import("../router.ts");

  FakeNotification.instances.length = 0;
  FakeNotification.permission = "granted";
  navigate({ tab: "today" });
  let focused = 0;
  const origFocus = window.focus;
  (window as any).focus = () => { focused++; };
  Object.defineProperty(document, "hidden", { value: true, configurable: true });
  try {
    pushNotify({
      id: "n-bg-card",
      kind: "notify",
      source: "assistant",
      text: "💬 Ownward 已回复\n巡检日志已分析完成",
      threadId: "u-bg-1",
      ts: "2026-12-07T10:05:00Z",
    });
    expect(FakeNotification.instances.length).toBe(1);
    const bn = FakeNotification.instances[0]!;
    expect(bn.title).toBe("💬 Ownward 已回复");
    expect(bn.options.body).toBe("巡检日志已分析完成");

    // 点击浏览器原生通知 → 聚焦窗口、关闭通知并跳到对应主助手事卡
    bn.onclick?.();
    expect(focused).toBe(1);
    expect(bn.closed).toBe(true);
    expect(route.value).toMatchObject({ tab: "work", item: "as:u-bg-1" });

    // macOS 桌面壳环境：跳过浏览器 Notification（由原生 UNUserNotificationCenter 承接）
    (window as any).__ownwardDesktop = { isDesktop: true };
    pushNotify({
      id: "n-desktop-skip",
      kind: "notify",
      source: "dispatch",
      text: "✅ 任务完成",
      taskId: "t-desktop-1",
      ts: "2026-12-07T10:06:00Z",
    });
    expect(FakeNotification.instances.length).toBe(1);

    // 桌面壳回调 window.__ownwardNavigate → SPA 直达并派发 nx-route-refocus（含同路由重聚焦）
    let refocusCount = 0;
    const onRefocus = () => { refocusCount++; };
    addEventListener("nx-route-refocus", onRefocus);
    try {
      expect((window as any).__ownwardNavigate("/?tab=work&item=t-desktop-1")).toBe(true);
      expect(route.value).toMatchObject({ tab: "work", item: "t-desktop-1" });
      expect((window as any).__ownwardNavigate("/?tab=work&item=t-desktop-1")).toBe(true);
      expect(refocusCount).toBe(2);
    } finally {
      removeEventListener("nx-route-refocus", onRefocus);
    }
  } finally {
    delete (window as any).__ownwardDesktop;
    Object.defineProperty(document, "hidden", { value: false, configurable: true });
    (window as any).focus = origFocus;
    notifyToasts.value = [];
  }
});

import { expect, test } from "bun:test";
import { useDomHarness } from "../test/dom-harness.ts";

const { h, mount, click, until, act, win } = useDomHarness({
  url: "http://127.0.0.1:4517/?tab=work&item=assistant",
  lang: "zh-CN",
  cleanupEach: true,
  routes: {
    "/api/work/items": { items: [], columns: {} },
    "/api/assistant": { messages: [] },
  },
  defaultReply: {},
});

test.each(["local", "remote"] as const)("%s 桌面侧栏只在异常时显示连接文字，宽窄切换保留重试时刻和设置入口", async (mode) => {
  const { App } = await import("./app.tsx");
  const { live, daemonState, loadError } = await import("./state.ts");
  const { ApiError } = await import("./api.ts");
  const { route, resetRouteForTests } = await import("./router.ts");
  const saved = location.href;
  const origin = mode === "remote" ? "https://example.test" : "http://127.0.0.1:4517";
  win.happyDOM.setURL(`${origin}/?tab=work&item=assistant`);
  resetRouteForTests();
  const { setRailCollapsed } = await import("./state/panes.ts");
  const online = { ok: true, retries: 0, retryInMs: 0 };
  const desktop = window as Window & { __ownwardDesktop?: { isDesktop: boolean; mode: string; serverLabel: string } };
  desktop.__ownwardDesktop = { isDesktop: true, mode, serverLabel: "Mac" };
  try {
    daemonState.value = { now: "", pid: 1, queue: 0, activeEngine: { provider: "codex", model: "", effort: "" } };
    live.value = { ...online, ok: false };
    const root = await mount(h(App, {}));
    const footer = () => root.querySelector<HTMLElement>(".nx-sidebar-settings")!;
    const gear = () => footer().querySelector<HTMLElement>(".nx-settings-gear")!;
    const detail = () => footer().querySelector(".nx-connection-detail")?.textContent;
    await until(() => footer() && root.querySelector(".nx-sb-engine"));
    expect(root.querySelector(".nx-sidebar[data-integrated-footer] .nx-sb-engine")?.textContent).toContain("当前活跃引擎Codex");
    expect(root.querySelector(".nx-sb-remote")?.textContent).toBe(mode === "remote" ? "Mac" : undefined);
    expect(root.querySelector(".nx-connection")).toBeNull();
    expect(footer().dataset.tone).toBe("connecting");
    expect(detail()).toBeUndefined();

    await act(() => { live.value = online; });
    expect(footer().dataset.tone).toBe("ok");
    expect(detail()).toBeUndefined();
    expect(gear().title).toContain("已连接");
    const settings = footer().querySelector<HTMLButtonElement>('button[data-nav-key="settings"]')!;
    expect(settings.textContent).toBe("系统设置");
    expect(settings.getAttribute("aria-keyshortcuts")).toBe("6");
    expect(settings.getAttribute("aria-describedby")).toBe(footer().querySelector('[role="status"]')?.id);

    await act(() => { daemonState.value = { ...daemonState.value!, queue: 20 }; });
    expect(detail()).toBeUndefined();
    expect(gear().title).toContain("20 件待分流");
    await act(() => { daemonState.value = { ...daemonState.value!, queue: 21 }; });
    expect(footer().dataset.tone).toBe("warn");
    expect(detail()).toBe("21 待分流");

    await act(() => { live.value = { ok: false, retries: 2, retryInMs: 6000 }; });
    expect(footer().dataset.tone).toBe("bad");
    expect(detail()).toBe("断线 · 6 秒后重连");
    await act(() => { live.value = { ...live.value, retryAt: Date.now() - 1 }; });
    await click('[data-act="collapse-rail"]');
    expect(footer().closest(".nx-slim-rail")).not.toBeNull();
    expect(detail()).toBe("重连中");
    await act(() => { loadError.value = new ApiError("auth", "403 denied", 403); });
    expect(detail()).toBe("无访问权限");
    expect(gear().title).toContain("403 denied");
    await act(() => {
      daemonState.value = { ...daemonState.value!, queue: 0 };
      loadError.value = null;
      live.value = online;
    });
    expect(footer().dataset.tone).toBe("ok");
    expect(detail()).toBeUndefined();
    await click('[data-act="expand-rail"]');
    await click(gear());
    expect(route.value.tab).toBe("settings");
    expect(footer().querySelector("button")?.getAttribute("aria-current")).toBe("page");
  } finally {
    delete desktop.__ownwardDesktop;
    loadError.value = null;
    live.value = online;
    setRailCollapsed(false);
    win.happyDOM.setURL(saved);
    resetRouteForTests();
  }
});

test("浏览器在本机使用设置连接灯，外部访问保留独立连接文字", async () => {
  const { App } = await import("./app.tsx");
  const { live } = await import("./state.ts");
  const { resetRouteForTests } = await import("./router.ts");
  const { usesIntegratedFooter } = await import("./desktop-bridge.ts");
  const saved = location.href;
  try {
    for (const host of ["127.0.0.1", "localhost", "[::1]"]) {
      win.happyDOM.setURL(`http://${host}:4517/`);
      expect(usesIntegratedFooter()).toBe(true);
    }
    win.happyDOM.setURL("https://example.test/?tab=work&item=assistant");
    resetRouteForTests();
    live.value = { ok: true, retries: 0, retryInMs: 0 };
    const root = await mount(h(App, {}));
    await until(() => root.querySelector(".nx-sb-engine"));
    expect(root.querySelector(".nx-connection")?.textContent).toContain("已连接");
    expect(root.querySelector(".nx-settings-gear")).toBeNull();
    expect(root.querySelector(".nx-sb-engine .nx-nav-label")).toBeNull();
  } finally {
    win.happyDOM.setURL(saved);
    resetRouteForTests();
  }
});

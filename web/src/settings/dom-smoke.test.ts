// 设置页冒烟（happy-dom）：分节导航改地址；通用 · 语言切英文 → 写 localStorage ownward-lang 并上报 /api/ui/lang，然后才重载；
// 皮肤卡点了写 ownward-skin-boot。verify.sh 在 web/ 下单独一个进程跑（WEB_DOM_TEST_FILES）。
import { afterAll, beforeAll, expect, test } from "bun:test";
import { Window } from "happy-dom";

const win = new Window({ url: "http://127.0.0.1:4517/next/?tab=settings&item=general" });
const g = globalThis as any;
const KEYS = ["window", "document", "navigator", "location", "history", "localStorage", "sessionStorage", "HTMLElement", "HTMLTextAreaElement", "HTMLInputElement", "HTMLSelectElement", "HTMLDialogElement",
  "Element", "Node", "Text", "Event", "KeyboardEvent", "MouseEvent", "CustomEvent", "matchMedia", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "addEventListener", "removeEventListener", "dispatchEvent", "DocumentFragment", "SVGElement", "Image"];
const saved: Record<string, unknown> = {};
const calls: { url: string; body: any }[] = [];
let h: any, render: any, act: any;
const reply = (url: string): unknown => {
  if (url === "/api/skins") return [];
  if (url === "/api/app/macos") return {
    ok: true,
    versionName: "9.9.0",
    build: 202612991,
    notes: "桌面版新特性",
    downloadUrl: "https://github.com/whtis/ownward/releases/download/v9.9.0/Ownward-macOS-arm64.dmg",
    releaseUrl: "https://github.com/whtis/ownward/releases/tag/v9.9.0",
    sha256: "a".repeat(64),
  };
  if (url === "/api/ui/lang") return { ok: true, lang: "en" };
  if (url === "/api/settings/schema") return { version: 2, nodes: {} };
  if (url === "/api/settings/effective") return { schemaVersion: 2, sourceDigest: "d", effective: {}, override: {}, provenance: {} };
  if (url === "/api/settings/operations/current") return { operation: null };
  if (url === "/api/skills") return { ok: true, managedRoot: "~/.ownward/skills", roots: { ownward: "~/.ownward/skills", claude: "~/.claude/skills", codex: "~/.codex/skills", agents: "~/.agents/skills" }, skills: [], scannedAt: "2026-11-29T00:00:00Z" };
  if (url === "/api/plugins") return {
    ok: true,
    pluginsRoot: "~/.ownward/plugins",
    plugins: [{
      id: "oncall-triage",
      name: "线上工单初筛助手",
      version: "1.0.0",
      description: "线上只读工单初筛插件",
      enabled: true,
      state: "ready",
      tools: ["oncall_triage_case"],
      larkPrefixes: ["排查", "纠正"],
      roles: ["owner-api-gateway"],
      allowedCommands: ["ops-cli"],
      hasSkill: true,
      shiftsCount: 0,
    }],
  };
  if (url === "/api/plugins/oncall-triage/toggle") return {
    ok: true,
    pluginsRoot: "~/.ownward/plugins",
    plugins: [{
      id: "oncall-triage",
      name: "线上工单初筛助手",
      version: "1.0.0",
      description: "线上只读工单初筛插件",
      enabled: false,
      state: "disabled",
      tools: [],
      larkPrefixes: ["排查", "纠正"],
      roles: ["owner-api-gateway"],
      allowedCommands: ["ops-cli"],
      hasSkill: true,
      shiftsCount: 0,
    }],
  };
  return { ok: true };
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeAll(async () => {
  for (const k of KEYS) { saved[k] = g[k]; const v = (win as any)[k]; g[k] = typeof v === "function" && /^[a-z]/.test(k) ? v.bind(win) : v; }
  saved.fetch = g.fetch;
  g.fetch = async (url: string, init?: RequestInit) => {
    const u = String(url).split("?")[0]!;
    calls.push({ url: u, body: init?.body ? JSON.parse(String(init.body)) : null });
    return new Response(JSON.stringify(reply(u)), { status: 200 });
  };
  ({ h, render } = await import("preact"));
  ({ act } = await import("preact/test-utils"));
  // 整目录合跑时 router.ts 是上一个文件加载的：按这个文件的 location 重来一遍（评审 L1）
  (await import("../router.ts")).resetRouteForTests();
});
afterAll(() => { for (const k of Object.keys(saved)) g[k] = saved[k]; win.close(); });

// 分节是按需 chunk（SettingsPage.tsx BODY）：挂上以后等那一节真的出来，不按固定毫秒猜
const until = async (pred: () => unknown) => { for (let i = 0; i < 150 && !pred(); i++) await act(async () => { await sleep(20); }); expect(!!pred()).toBe(true); };
const mount = async (node: unknown) => { const root = document.createElement("div"); document.body.appendChild(root); await act(() => render(node, root)); return root; };

test("通用 · 语言：切 English → localStorage ownward-lang=en、POST /api/ui/lang {lang:en}，上报回来才重载", async () => {
  const { SettingsPage } = await import("./SettingsPage.tsx");
  const lang = await import("./lang.ts");
  let reloaded = 0, langPostedBeforeReload = false;
  lang.page.reload = () => { reloaded++; langPostedBeforeReload = calls.some((c) => c.url === "/api/ui/lang"); };
  const root = await mount(h(SettingsPage, {}));
  await until(() => root.querySelector("#nx-set-lang"));
  expect(root.querySelector("#nx-set-title")?.textContent).toBe("通用");
  const sel = root.querySelector("#nx-set-lang") as HTMLSelectElement;
  expect(sel).not.toBeNull();
  calls.length = 0;
  await act(async () => { sel.value = "en"; sel.dispatchEvent(new Event("change", { bubbles: true })); await sleep(30); });
  expect(localStorage.getItem("ownward-lang")).toBe("en");
  expect(calls.find((c) => c.url === "/api/ui/lang")?.body).toEqual({ lang: "en" });
  expect(reloaded).toBe(1);
  expect(langPostedBeforeReload).toBe(true);
  render(null, root);
});

test("通用 · 皮肤：点「深海」与「跟随系统」写首屏缓存，格式和 boot 读的一致", async () => {
  const { SettingsPage } = await import("./SettingsPage.tsx");
  const root = await mount(h(SettingsPage, {}));
  await until(() => root.querySelector(".nx-set-skin-pick"));
  const card = [...root.querySelectorAll(".nx-set-skin-pick")].find((b) => b.textContent?.includes("深海")) as HTMLElement;
  await act(async () => { card.click(); await sleep(10); });
  const boot = JSON.parse(localStorage.getItem("ownward-skin-boot") || "null");
  expect(boot).toEqual({ mode: "dark", accent: "#58a6ff", accent2: "#38bdf8", wp: "", intensity: "normal", themeColor: "#0d1117", palette: "midnight" });
  expect(localStorage.getItem("ownward-skin")).toBe("midnight-dark");
  expect(document.documentElement.dataset.palette).toBe("midnight");
  const autoBtn = root.querySelector('[data-mode-opt="auto"]') as HTMLElement;
  await act(async () => { autoBtn.click(); await sleep(10); });
  expect(localStorage.getItem("ownward-skin-mode")).toBe("auto");
  render(null, root);
});

test("分节导航：点「审批」→ 地址 ?tab=settings&item=approvals，标题跟着变", async () => {
  const { SettingsPage } = await import("./SettingsPage.tsx");
  const root = await mount(h(SettingsPage, {}));
  const btn = [...root.querySelectorAll(".nx-set-nav-item")].find((b) => b.textContent?.startsWith("审批")) as HTMLElement;
  await act(async () => { btn.click(); await sleep(20); });
  expect(location.search).toBe("?tab=settings&item=approvals");
  expect(root.querySelector("#nx-set-title")?.textContent).toBe("审批");
  expect(root.querySelector(".nx-set-footer")?.textContent).toContain("Tis Wu · Apache-2.0");
  render(null, root);
});

test("Skills 分节：引导前往一级「插件」中心统一管理插件与连接器", async () => {
  const { SettingsPage } = await import("./SettingsPage.tsx");
  const root = await mount(h(SettingsPage, {}));
  const btn = [...root.querySelectorAll(".nx-set-nav-item")].find((b) => b.getAttribute("data-section") === "skills") as HTMLElement;
  await act(async () => { btn.click(); await sleep(20); });
  await until(() => [...root.querySelectorAll("button")].some((b) => b.textContent?.includes("前往「插件」中心")));
  const jumpBtn = [...root.querySelectorAll("button")].find((b) => b.textContent?.includes("前往「插件」中心")) as HTMLElement;
  await act(async () => { jumpBtn.click(); await sleep(20); });
  expect(location.search).toBe("?tab=plugins");
  render(null, root);
});

test("通用 · 关于与更新：浏览器模式拉取 /api/app/macos 展示新版本与外链；桌面壳模式走原生桥接", async () => {
  const { SettingsPage } = await import("./SettingsPage.tsx");
  const { navigate } = await import("../router.ts");
  const { daemonState } = await import("../state.ts");
  daemonState.value = { version: "4.4.0", build: "dev" } as any;
  await act(async () => { navigate({ tab: "settings", item: "general", field: null }); await sleep(20); });
  const root = await mount(h(SettingsPage, {}));
  await until(() => root.querySelector("#nx-set-about"));
  expect(root.querySelector('#nx-set-about a[href="https://github.com/whtis/ownward"]')).not.toBeNull();
  expect(root.querySelector('#nx-set-about a[href="https://whtis.github.io/ownward/"]')).not.toBeNull();

  const checkBtn = root.querySelector('[data-act="check-update"]') as HTMLButtonElement;
  expect(checkBtn).not.toBeNull();
  await act(async () => { checkBtn.click(); await sleep(30); });
  await until(() => root.querySelector('[data-update-status="available"]'));
  expect(root.querySelector('[data-update-status="available"]')?.textContent).toContain("v9.9.0");
  expect(root.querySelector('[data-act="install-update"]')?.textContent).toBe("下载安装包");
  render(null, root);

  // 桌面壳模式：存在 __ownwardDesktop 时走原生桥接并响应 ownward:desktop-update 事件
  const actions: string[] = [];
  (window as any).__ownwardDesktop = { isDesktop: true, version: "4.4.0", build: 202612022, post: (a: string) => actions.push(a) };
  try {
    const deskRoot = await mount(h(SettingsPage, {}));
    await until(() => deskRoot.querySelector("#nx-set-about"));
    expect(actions).toContain("getState");
    const deskCheck = deskRoot.querySelector('[data-act="check-update"]') as HTMLButtonElement;
    await act(async () => { deskCheck.click(); await sleep(10); });
    expect(actions).toContain("checkUpdate");
    await act(async () => {
      window.dispatchEvent(new CustomEvent("ownward:desktop-update", {
        detail: {
          isDesktop: true,
          version: "4.4.0",
          build: 202612022,
          installKind: "bundled",
          phase: "available",
          available: {
            versionName: "4.5.0",
            build: 202612031,
            notes: "桌面更新测试",
            downloadUrl: "https://github.com/whtis/ownward/releases/download/v4.5.0/Ownward-macOS-arm64.dmg",
            releaseUrl: "https://github.com/whtis/ownward/releases/tag/v4.5.0",
          },
        },
      }));
      await sleep(10);
    });
    const installBtn = deskRoot.querySelector('[data-act="install-update"]') as HTMLButtonElement;
    expect(installBtn?.textContent).toBe("立即更新");
    await act(async () => { installBtn.click(); await sleep(10); });
    expect(actions).toContain("installUpdate");
    render(null, deskRoot);
  } finally {
    delete (window as any).__ownwardDesktop;
  }

  // 远程桌面客户端模式：展示连接模式与切换入口、本机通知开关，页脚同时展示桌面端与远端主机版本
  const remotePosts: Array<{ action: string; payload?: Record<string, unknown> }> = [];
  (window as any).__ownwardDesktop = {
    isDesktop: true,
    mode: "remote",
    isRemote: true,
    serverLabel: "Mac Studio",
    serverOrigin: "https://mac-studio.tailnet.ts.net",
    localNotificationsEnabled: true,
    version: "4.8.0",
    build: 202612081,
    post: (action: string, payload?: Record<string, unknown>) => remotePosts.push({ action, payload }),
  };
  try {
    daemonState.value = { version: "4.8.2", build: "abc123def456" } as any;
    const remoteRoot = await mount(h(SettingsPage, {}));
    await until(() => remoteRoot.querySelector('[data-about-connection="true"]'));
    expect(remoteRoot.querySelector('[data-about-connection="true"]')?.textContent).toContain("Mac Studio");
    const switchBtn = remoteRoot.querySelector('[data-act="open-connection-settings"]') as HTMLButtonElement;
    await act(async () => { switchBtn.click(); await sleep(10); });
    expect(remotePosts.some((p) => p.action === "openConnectionSettings")).toBe(true);

    const notifyBox = remoteRoot.querySelector('[data-pref="localNotificationsEnabled"]') as HTMLInputElement;
    expect(notifyBox?.checked).toBe(true);
    await act(async () => {
      notifyBox.checked = false;
      notifyBox.dispatchEvent(new Event("change", { bubbles: true }));
      await sleep(10);
    });
    expect(remotePosts.some((p) => p.action === "setLocalNotifications" && p.payload?.enabled === false)).toBe(true);
    expect(remoteRoot.querySelector(".nx-set-footer")?.textContent).toContain("v4.8.0");
    expect(remoteRoot.querySelector(".nx-set-footer")?.textContent).toContain("v4.8.2");
    render(null, remoteRoot);
  } finally {
    delete (window as any).__ownwardDesktop;
  }
});

// 设置页冒烟（happy-dom）：分节导航改地址；通用 · 语言切英文 → 写 localStorage ownward-lang 并上报 /api/ui/lang，然后才重载；
// 皮肤卡点了写 ownward-skin-boot。verify.sh 在 web/ 下单独一个进程跑（WEB_DOM_TEST_FILES）。
import { expect, test } from "bun:test";
import { useDomHarness } from "../../test/dom-harness.ts";

const { h, render, act, mount, until, sleep, calls } = useDomHarness({
  url: "http://127.0.0.1:4517/next/?tab=settings&item=general",
  routes: {
    "/api/skins": [],
    "/api/app/macos": {
      ok: true,
      versionName: "9.9.0",
      build: 202612991,
      notes: "## Highlights\n\n- **Main chat live progress**: supports `/api/search` and [release notes](https://github.com/whtis/ownward/releases)\n- Security check: <img src=x onerror=alert(1)> [bad](javascript:alert(1))",
      downloadUrl: "https://github.com/whtis/ownward/releases/download/v9.9.0/Ownward-macOS-arm64.dmg",
      releaseUrl: "https://github.com/whtis/ownward/releases/tag/v9.9.0",
      sha256: "a".repeat(64),
    },
    "/api/app/windows": {
      ok: true,
      versionName: "9.9.1",
      build: 202612992,
      notes: "- Windows desktop update check",
      downloadUrl: "https://github.com/whtis/ownward/releases/download/v9.9.1/Ownward-Windows-x64-Setup.exe",
      releaseUrl: "https://github.com/whtis/ownward/releases/tag/v9.9.1",
      sha256: "b".repeat(64),
    },
    "/api/ui/lang": { ok: true, lang: "en" },
    "/api/settings/schema": { version: 2, nodes: {} },
    "/api/settings/effective": { schemaVersion: 2, sourceDigest: "d", effective: {}, override: {}, provenance: {} },
    "/api/settings/operations/current": { operation: null },
    "/api/skills": { ok: true, managedRoot: "~/.ownward/skills", roots: { ownward: "~/.ownward/skills", claude: "~/.claude/skills", codex: "~/.codex/skills", agents: "~/.agents/skills" }, skills: [], scannedAt: "2026-11-29T00:00:00Z" },
    "/api/plugins": {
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
    },
    "/api/plugins/oncall-triage/toggle": {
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
    },
  },
});

test("通用 · 语言：切 English → localStorage ownward-lang=en、POST /api/ui/lang {lang:en}，上报回来才重载", async () => {
  const { SettingsPage } = await import("./SettingsPage.tsx");
  const lang = await import("./lang.ts");
  let reloaded = 0, langPostedBeforeReload = false;
  lang.page.reload = () => { reloaded++; langPostedBeforeReload = calls.some((c) => c.path === "/api/ui/lang"); };
  const root = await mount(h(SettingsPage, {}));
  await until(() => root.querySelector("#nx-set-lang"));
  expect(root.querySelector("#nx-set-title")?.textContent).toBe("通用");
  const sel = root.querySelector("#nx-set-lang") as HTMLSelectElement;
  expect(sel).not.toBeNull();
  calls.length = 0;
  await act(async () => { sel.value = "en"; sel.dispatchEvent(new Event("change", { bubbles: true })); await sleep(30); });
  expect(localStorage.getItem("ownward-lang")).toBe("en");
  expect(calls.find((c) => c.path === "/api/ui/lang")?.body).toEqual({ lang: "en" });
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
  // 更新日志按安全 Markdown 渲染：支持标题/列表/加粗/行内代码/外链，转义原始 HTML 并拦截 javascript: 链接
  const webNotes = root.querySelector(".nx-set-about-notes-md.nx-md")!;
  expect(webNotes).not.toBeNull();
  expect(webNotes.querySelector(".md-h2")?.textContent).toBe("Highlights");
  expect(webNotes.querySelectorAll("ul > li").length).toBe(2);
  expect(webNotes.querySelector("strong")?.textContent).toBe("Main chat live progress");
  expect(webNotes.querySelector("code")?.textContent).toBe("/api/search");
  expect(webNotes.querySelector('a[href="https://github.com/whtis/ownward/releases"]')?.textContent).toBe("release notes");
  expect(webNotes.textContent).not.toContain("**");
  expect(webNotes.textContent).not.toContain("`/api/search`");
  expect(webNotes.querySelector("img, script")).toBeNull();
  expect(webNotes.querySelector('a[href^="javascript:"]')).toBeNull();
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
            notes: "- **桌面更新测试**：新增 `own stage` 能力与 <script>alert(1)</script>",
            downloadUrl: "https://github.com/whtis/ownward/releases/download/v4.5.0/Ownward-macOS-arm64.dmg",
            releaseUrl: "https://github.com/whtis/ownward/releases/tag/v4.5.0",
          },
        },
      }));
      await sleep(10);
    });
    const deskNotes = deskRoot.querySelector(".nx-set-about-notes-md.nx-md")!;
    expect(deskNotes).not.toBeNull();
    expect(deskNotes.querySelector("ul > li strong")?.textContent).toBe("桌面更新测试");
    expect(deskNotes.querySelector("code")?.textContent).toBe("own stage");
    expect(deskNotes.querySelector("script")).toBeNull();
    expect(deskNotes.textContent).not.toContain("**");
    const installBtn = deskRoot.querySelector('[data-act="install-update"]') as HTMLButtonElement;
    expect(installBtn?.textContent).toBe("立即更新");
    await act(async () => { installBtn.click(); await sleep(10); });
    expect(actions).toContain("installUpdate");
    render(null, deskRoot);
  } finally {
    delete (window as any).__ownwardDesktop;
  }

  // 远程桌面客户端模式：展示连接模式与多设备列表切换入口、本机通知开关，页脚同时展示桌面端与远端主机版本
  const remotePosts: Array<{ action: string; payload?: Record<string, unknown> }> = [];
  (window as any).__ownwardDesktop = {
    isDesktop: true,
    mode: "remote",
    isRemote: true,
    serverLabel: "Mac Studio",
    serverOrigin: "https://mac-studio.tailnet.ts.net",
    activeProfileId: "prof-a",
    canConnectRemote: true,
    profiles: [
      { id: "prof-a", name: "Mac Studio", displayLabel: "Mac Studio", url: "https://mac-studio.tailnet.ts.net", hostDisplay: "mac-studio.tailnet.ts.net", hasToken: true, active: true },
      { id: "prof-b", name: "MacBook Pro", displayLabel: "MacBook Pro", url: "https://mbp.tailnet.ts.net", hostDisplay: "mbp.tailnet.ts.net", hasToken: true, active: false },
    ],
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

    // 多设备快速切换列表：展示本机与已保存远程设备，点选切换 / 编辑 / 切回本机均走桌面桥接且不泄露令牌
    const devicesBox = remoteRoot.querySelector('[data-about-devices="true"]');
    expect(devicesBox?.textContent).toContain("Mac Studio");
    expect(devicesBox?.textContent).toContain("MacBook Pro");
    expect(remoteRoot.querySelector('[data-device-id="prof-a"]')?.getAttribute("data-active")).toBe("true");
    expect(remoteRoot.querySelector('[data-device-id="prof-b"]')?.getAttribute("data-active")).toBeNull();

    const switchToB = remoteRoot.querySelector('[data-act="switch-device"][data-profile-id="prof-b"]') as HTMLButtonElement;
    expect(switchToB).toBeTruthy();
    await act(async () => { switchToB.click(); await sleep(10); });
    expect(remotePosts.some((p) => p.action === "switchToProfile" && p.payload?.profileId === "prof-b")).toBe(true);

    // 原生回推状态后解除切换中状态，支持继续编辑或切回本机
    await act(async () => {
      window.dispatchEvent(new CustomEvent("ownward:desktop-update", { detail: { ...(window as any).__ownwardDesktop } }));
      await sleep(10);
    });
    const editB = remoteRoot.querySelector('[data-act="edit-device"][data-profile-id="prof-b"]') as HTMLButtonElement;
    await act(async () => { editB.click(); await sleep(10); });
    expect(remotePosts.some((p) => p.action === "openConnectionSettings" && p.payload?.mode === "edit" && p.payload?.profileId === "prof-b")).toBe(true);

    const switchLocal = remoteRoot.querySelector('[data-act="switch-device-local"]') as HTMLButtonElement;
    await act(async () => { switchLocal.click(); await sleep(10); });
    expect(remotePosts.some((p) => p.action === "switchToLocal")).toBe(true);

    const addBtn = remoteRoot.querySelector('[data-act="add-device"]') as HTMLButtonElement;
    await act(async () => { addBtn.click(); await sleep(10); });
    expect(remotePosts.some((p) => p.action === "openConnectionSettings" && p.payload?.mode === "add")).toBe(true);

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

  // Windows 浏览器模式：服务端 platform=win32 时走 /api/app/windows?remote=1 并展示 Windows 更新文案（不出现 DMG）
  daemonState.value = { version: "4.9.0", build: "dev", platform: "win32" } as any;
  const winRoot = await mount(h(SettingsPage, {}));
  await until(() => winRoot.querySelector("#nx-set-about"));
  expect(winRoot.querySelector("#nx-set-about")?.textContent).toContain("检查最新 Windows 桌面版本");
  const winCheck = winRoot.querySelector('[data-act="check-update"]') as HTMLButtonElement;
  await act(async () => { winCheck.click(); await sleep(30); });
  await until(() => winRoot.querySelector('[data-update-status="available"]'));
  expect(winRoot.querySelector('[data-update-status="available"]')?.textContent).toContain("v9.9.1");
  expect(winRoot.querySelector("#nx-set-about")?.textContent).toContain("Windows 桌面安装包");
  expect(winRoot.querySelector("#nx-set-about")?.textContent).not.toContain("桌面 DMG");
  render(null, winRoot);

  // Windows 桌面壳模式：快捷键修饰符切换为 Ctrl+ / Ctrl+Shift+，且就绪提示引导按安装向导而非拖入「应用程序」
  const { modKey } = await import("../desktop-bridge.ts");
  expect(modKey("K")).toBe("⌘K");
  expect(modKey(1, true)).toBe("⌘⇧1");
  (window as any).__ownwardDesktop = { isDesktop: true, platform: "windows", version: "4.9.0", build: 202612142, post: () => {} };
  try {
    expect(modKey("K")).toBe("Ctrl+K");
    expect(modKey(1, true)).toBe("Ctrl+Shift+1");
    const winDeskRoot = await mount(h(SettingsPage, {}));
    await until(() => winDeskRoot.querySelector("#nx-set-about"));
    await act(async () => {
      window.dispatchEvent(new CustomEvent("ownward:desktop-update", {
        detail: {
          isDesktop: true,
          platform: "windows",
          phase: "ready",
          autoSwapReady: false,
          available: { versionName: "4.9.0", build: 202612143, downloadUrl: "https://github.com/whtis/ownward/releases/download/v4.9.0/Ownward-Windows-x64-Setup.exe" },
        },
      }));
      await sleep(10);
    });
    expect(winDeskRoot.querySelector("#nx-set-about")?.textContent).toContain("按安装向导完成更新后重启");
    expect(winDeskRoot.querySelector("#nx-set-about")?.textContent).not.toContain("拖入「应用程序」");
    await act(async () => {
      window.dispatchEvent(new CustomEvent("ownward:desktop-update", {
        detail: {
          isDesktop: true,
          platform: "windows",
          phase: "ready",
          autoSwapReady: true,
          available: { versionName: "4.12.0", build: 202612261, downloadUrl: "https://github.com/whtis/ownward/releases/download/v4.12.0/Ownward-Windows-x64-Setup.exe" },
        },
      }));
      await sleep(10);
    });
    expect(winDeskRoot.querySelector("#nx-set-about")?.textContent).toContain("从系统托盘退出时自动安装");
    await act(async () => {
      window.dispatchEvent(new CustomEvent("ownward:desktop-update", {
        detail: {
          isDesktop: true,
          platform: "windows",
          phase: "failed",
          error: "上次自动更新至 v4.12.0（构建 202612261）未能生效：安装目录被占用",
        },
      }));
      await sleep(10);
    });
    expect(winDeskRoot.querySelector('[data-update-status="failed"]')?.textContent).toBe("更新未完成");
    expect(winDeskRoot.querySelector("#nx-set-about .nx-set-issue")?.textContent).toContain("安装目录被占用");
    render(null, winDeskRoot);
  } finally {
    delete (window as any).__ownwardDesktop;
  }
});

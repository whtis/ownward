// 侧栏静默更新胶囊冒烟测试（happy-dom）：
// 1. 桌面壳 bundled ready 态渲染胶囊、点击展开 Popover 并在存在运行中任务时展示护栏提示；
// 2. 点「重启并更新」「退出时安装」「× 跳过」触发对应原生桥接指令，dismissedBuild 匹配后胶囊自动隐藏；
// 3. 浏览器模式下 daemonState.build 变化显示「刷新加载新版界面」胶囊。
import { expect, test } from "bun:test";
import { useDomHarness } from "../test/dom-harness.ts";

const { h, render, act, sleep, until } = useDomHarness({
  url: "http://127.0.0.1:4517/?tab=work&item=assistant",
  resetRouter: false,
});

test("桌面壳 ready 态显示低调胶囊、展示运行中任务护栏并支持重启/退出安装/版本级静音", async () => {
  const posted: Array<{ action: string; payload?: Record<string, unknown> }> = [];
  (window as any).__ownwardDesktop = {
    isDesktop: true,
    version: "4.7.0",
    build: 202612061,
    post: (action: string, payload?: Record<string, unknown>) => posted.push({ action, payload }),
  };

  const { UpdatePill } = await import("./UpdatePill.tsx");
  const { workItems } = await import("./state/work.ts");
  workItems.value = { items: [{ id: "t1", column: "running" }] } as any;

  const root = document.createElement("div");
  document.body.appendChild(root);
  try {
    await act(() => render(h(UpdatePill, {}), root));
    expect(posted.some((p) => p.action === "getState")).toBe(true);
    expect(root.querySelector(".nx-upd-pill")).toBeNull();

    // 推送 ready 状态：显示胶囊，不主动弹 Popover（非强制更新）
    await act(async () => {
      window.dispatchEvent(new CustomEvent("ownward:desktop-update", {
        detail: {
          isDesktop: true,
          version: "4.7.0",
          build: 202612061,
          installKind: "bundled",
          phase: "ready",
          autoSwapReady: true,
          canAutoSwap: true,
          autoDownload: true,
          installOnQuit: true,
          dismissedBuild: 0,
          mandatory: false,
          available: {
            versionName: "4.8.0",
            build: 202612081,
            notes: "- **支持静默自动更新**：新增 `own stage` 与 [发行说明](https://github.com/whtis/ownward/releases)\n- 优化性能 <img src=x onerror=alert(1)>",
            downloadUrl: "https://github.com/whtis/ownward/releases/download/v4.8.0/Ownward-macOS-arm64.dmg",
            updateUrl: "https://github.com/whtis/ownward/releases/download/v4.8.0/Ownward-macOS-arm64.zip",
            updateSizeBytes: 50 * 1024 * 1024,
            releaseUrl: "https://github.com/whtis/ownward/releases/tag/v4.8.0",
          },
        },
      }));
      await sleep(10);
    });

    const pill = root.querySelector(".nx-upd-pill");
    expect(pill).not.toBeNull();
    expect(pill?.textContent).toContain("4.8.0");
    expect(root.querySelector(".nx-upd-pop")).toBeNull();

    // 点击胶囊展开 Popover，显示运行中任务提示
    await act(async () => {
      (root.querySelector('[data-act="open-update-popover"]') as HTMLButtonElement).click();
      await sleep(10);
    });
    expect(root.querySelector(".nx-upd-pop")).not.toBeNull();
    const popNotes = await until(() => {
      const el = root.querySelector(".nx-upd-pop-notes.nx-md");
      return el && el.querySelectorAll("ul > li").length === 2 ? el : null;
    });
    expect(popNotes.querySelectorAll("ul > li").length).toBe(2);
    expect(popNotes.querySelector("strong")?.textContent).toBe("支持静默自动更新");
    expect(popNotes.querySelector("code")?.textContent).toBe("own stage");
    expect(popNotes.querySelector('a[href="https://github.com/whtis/ownward/releases"]')?.textContent).toBe("发行说明");
    expect(popNotes.textContent).not.toContain("**");
    expect(popNotes.querySelector("img, script")).toBeNull();
    expect(root.querySelector('[data-running-guard="true"]')?.textContent).toContain("1");

    // 点击「重启并更新」
    await act(async () => {
      (root.querySelector('[data-act="restart-and-install"]') as HTMLButtonElement).click();
      await sleep(10);
    });
    expect(posted.some((p) => p.action === "restartAndInstall")).toBe(true);

    // 点 × 跳过此版本
    await act(async () => {
      (root.querySelector('[data-act="dismiss-update"]') as HTMLButtonElement).click();
      await sleep(10);
    });
    expect(posted.some((p) => p.action === "dismissUpdate")).toBe(true);

    // 原生回推 dismissedBuild === 202612081 后胶囊隐藏
    await act(async () => {
      window.dispatchEvent(new CustomEvent("ownward:desktop-update", {
        detail: {
          isDesktop: true,
          version: "4.7.0",
          build: 202612061,
          installKind: "bundled",
          phase: "ready",
          autoSwapReady: true,
          dismissedBuild: 202612081,
          mandatory: false,
          available: {
            versionName: "4.8.0",
            build: 202612081,
            downloadUrl: "https://github.com/whtis/ownward/releases/download/v4.8.0/Ownward-macOS-arm64.dmg",
          },
        },
      }));
      await sleep(10);
    });
    expect(root.querySelector(".nx-upd-pill")).toBeNull();
  } finally {
    render(null, root);
    root.remove();
    workItems.value = null;
    delete (window as any).__ownwardDesktop;
  }
});

test("纯浏览器模式：服务端 build 变更时展示刷新加载新版界面胶囊，点 × 隐藏", async () => {
  const { UpdatePill } = await import("./UpdatePill.tsx");
  const { daemonState } = await import("./state.ts");
  daemonState.value = { version: "4.7.0", build: "aaa111222333" } as any;

  const root = document.createElement("div");
  document.body.appendChild(root);
  try {
    await act(async () => {
      render(h(UpdatePill, {}), root);
      await sleep(10);
    });
    expect(root.querySelector('[data-kind="web-reload"]')).toBeNull();

    await act(async () => {
      daemonState.value = { version: "4.7.1", build: "bbb444555666" } as any;
      await sleep(10);
    });
    expect(root.querySelector('[data-kind="web-reload"]')).not.toBeNull();

    await act(async () => {
      (root.querySelector(".nx-upd-x") as HTMLButtonElement).click();
      await sleep(10);
    });
    expect(root.querySelector('[data-kind="web-reload"]')).toBeNull();
  } finally {
    render(null, root);
    root.remove();
  }
});

test("远程 macOS 客户端模式：远端 build 变更仍展示刷新界面胶囊，且客户端更新不误弹中断任务护栏", async () => {
  const { UpdatePill } = await import("./UpdatePill.tsx");
  const { daemonState } = await import("./state.ts");
  const { workItems } = await import("./state/work.ts");
  (window as any).__ownwardDesktop = {
    isDesktop: true,
    mode: "remote",
    isRemote: true,
    serverLabel: "Mac Studio",
    serverOrigin: "https://mac-studio.tailnet.ts.net",
    version: "4.7.0",
    build: 202612061,
    post: () => {},
  };
  daemonState.value = { version: "4.8.0", build: "ccc111222333" } as any;
  workItems.value = { items: [{ id: "t-remote-1", column: "running" }] } as any;

  const root = document.createElement("div");
  document.body.appendChild(root);
  try {
    await act(async () => {
      render(h(UpdatePill, {}), root);
      await sleep(10);
    });
    expect(root.querySelector('[data-kind="web-reload"]')).toBeNull();

    // 远端主机升级了前端 build → 远程桌面端也应显示刷新胶囊
    await act(async () => {
      daemonState.value = { version: "4.8.1", build: "ddd444555666" } as any;
      await sleep(10);
    });
    const reload = root.querySelector('[data-kind="web-reload"] [data-act="web-reload-update"]')!;
    expect(reload.querySelector(".nx-upd-label")?.textContent).toBe("远端已更新");
    expect(reload.querySelector(".nx-upd-refresh")?.textContent).toBe("刷新界面");
    expect(reload.getAttribute("aria-label")).toBe("远端已更新 · 刷新界面");

    // 远端客户端自身收到 ready 更新包时，展开 Popover 不应提示「中断后台任务」
    await act(async () => {
      window.dispatchEvent(new CustomEvent("ownward:desktop-update", {
        detail: {
          isDesktop: true,
          mode: "remote",
          isRemote: true,
          version: "4.7.0",
          build: 202612061,
          installKind: "bundled",
          phase: "ready",
          autoSwapReady: true,
          canAutoSwap: true,
          dismissedBuild: 0,
          available: {
            versionName: "4.8.0",
            build: 202612081,
            downloadUrl: "https://github.com/whtis/ownward/releases/download/v4.8.0/Ownward-macOS-arm64.dmg",
            updateUrl: "https://github.com/whtis/ownward/releases/download/v4.8.0/Ownward-macOS-arm64.zip",
          },
        },
      }));
      await sleep(10);
    });
    await act(async () => {
      (root.querySelector('[data-act="open-update-popover"]') as HTMLButtonElement).click();
      await sleep(10);
    });
    expect(root.querySelector(".nx-upd-pop")).not.toBeNull();
    expect(root.querySelector('[data-running-guard="true"]')).toBeNull();
  } finally {
    render(null, root);
    root.remove();
    workItems.value = null;
    delete (window as any).__ownwardDesktop;
  }
});

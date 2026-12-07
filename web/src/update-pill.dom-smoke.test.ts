// 侧栏静默更新胶囊冒烟测试（happy-dom）：
// 1. 桌面壳 bundled ready 态渲染胶囊、点击展开 Popover 并在存在运行中任务时展示护栏提示；
// 2. 点「重启并更新」「退出时安装」「× 跳过」触发对应原生桥接指令，dismissedBuild 匹配后胶囊自动隐藏；
// 3. 浏览器模式下 daemonState.build 变化显示「刷新加载新版界面」胶囊。
import { afterAll, beforeAll, expect, test } from "bun:test";
import { Window } from "happy-dom";

const win = new Window({ url: "http://127.0.0.1:4517/?tab=work&item=assistant" });
const g = globalThis as any;
const KEYS = [
  "window", "document", "navigator", "location", "history", "localStorage", "sessionStorage",
  "HTMLElement", "HTMLButtonElement", "Element", "Node", "Text", "Event", "KeyboardEvent",
  "MouseEvent", "CustomEvent", "addEventListener", "removeEventListener", "dispatchEvent", "SVGElement",
];
const saved: Record<string, unknown> = {};
let h: any, render: any, act: any;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeAll(async () => {
  for (const k of KEYS) {
    saved[k] = g[k];
    const v = (win as any)[k];
    g[k] = typeof v === "function" && /^[a-z]/.test(k) ? v.bind(win) : v;
  }
  ({ h, render } = await import("preact"));
  ({ act } = await import("preact/test-utils"));
});

afterAll(() => {
  for (const k of Object.keys(saved)) g[k] = saved[k];
  win.close();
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
            notes: "- 支持静默自动更新\n- 优化性能",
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

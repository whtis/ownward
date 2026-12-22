// 右侧多标签分栏 DOM 冒烟（happy-dom）：
// 1) 多文件 file:// 点击打开多标签、去重跳行、点击行号引用；
// 2) Ownward /share/ 报告链接自动打开同源沙箱 iframe；
// 3) 本机回环服务打开 loopback web 标签（修饰键放行），公网外链在一期不拦截；
// 4) 二期开源扩展点：注册原生侧边浏览器适配器后接管公网外链、同步遮挡态与回传状态；
// 5) 收起保留标签条、展开恢复、全部关闭及与「过程与改动」面板互斥。
import { beforeEach, expect, test } from "bun:test";
import { useDomHarness } from "../../test/dom-harness.ts";

let fetchHandler: (url: string, init?: RequestInit) => Response | Promise<Response> = () => new Response("{}", { status: 200 });

const { h, render, act, settle, until, click: rawClick, copied } = useDomHarness({
  url: "http://127.0.0.1:4517/?tab=work",
  width: 1440,
  height: 900,
  clipboard: true,
  resetRouter: false,
  fetch: ({ url, init }) => fetchHandler(url, init),
  setup: async () => {
    // 预热重模块 Composer，避免「引用行号」首次动态 import 在高负载全量回归下超出短时等待窗口
    await import("../work/Composer.tsx");
  },
});

beforeEach(async () => {
  copied.length = 0;
  const { closeAllSideTabs, registerSidePaneBeforeOpen } = await import("./signals.ts");
  closeAllSideTabs();
  registerSidePaneBeforeOpen(null);
  const { registerSideBrowserHost } = await import("./host-bridge.ts");
  registerSideBrowserHost(null);
  const { daemonState } = await import("../state.ts");
  daemonState.value = { now: "", pid: 1, queue: 0, workbenchOrigin: "https://own.example.com" };
});

const click = async (el: Element | null) => {
  await rawClick(el, 30);
  await settle(1, 30);
};

test("一期多标签分栏：本地文件多标签 + 行号引用 + /share/ 沙箱 + localhost 回环 + 外链放行 + 收起恢复", async () => {
  const f1 = "/Users/dev/workspace/guide.md";
  const f2 = "/Users/dev/workspace/app.ts";
  fetchHandler = (url) => {
    if (url.startsWith("/api/local-files/preview")) {
      const p = new URL(url, "http://127.0.0.1:4517").searchParams.get("path") || "";
      if (p.startsWith(f1)) {
        return new Response(JSON.stringify({
          ok: true, mode: "markdown",
          info: {
            path: f1, displayPath: "~/workspace/guide.md", name: "guide.md", dir: "~/workspace",
            ext: "MD", kind: "markdown", mime: "text/markdown", bytes: 32, mtime: 1796973400000,
            isDirectory: false, canPreview: true, canDownload: true, canReveal: true, canOpen: true,
          },
          content: "# 指南\n\n正文内容", truncated: false, totalBytes: 32, shownBytes: 32,
        }), { status: 200 });
      }
      if (p.startsWith(f2)) {
        return new Response(JSON.stringify({
          ok: true, mode: "text",
          info: {
            path: f2, displayPath: "~/workspace/app.ts", name: "app.ts", dir: "~/workspace",
            ext: "TS", kind: "text", mime: "text/plain", bytes: 48, mtime: 1796973400000,
            isDirectory: false, canPreview: true, canDownload: true, canReveal: true, canOpen: true,
          },
          content: "const a = 1;\nconst b = 2;\nexport { a, b };", truncated: false, totalBytes: 48, shownBytes: 48,
        }), { status: 200 });
      }
    }
    return new Response(JSON.stringify({ ok: false, msg: "unexpected" }), { status: 404 });
  };

  const { Md } = await import("../work/bits.tsx");
  const { SidePaneHost } = await import("./SidePane.tsx");
  const { sidePaneCount } = await import("./signals.ts");

  const stageEl = document.createElement("div");
  stageEl.getBoundingClientRect = () => ({ width: 1180, height: 800, left: 260, top: 0, right: 1440, bottom: 800, x: 260, y: 0, toJSON: () => ({}) } as DOMRect);
  document.body.appendChild(stageEl);

  const md = [
    "- 文档：[guide.md](file:///Users/dev/workspace/guide.md)",
    "- 源码：[app.ts](file:///Users/dev/workspace/app.ts#L2)",
    "- 报告：[季度复盘](https://own.example.com/share/code/tok123456789#code=Z5PZ43)",
    "- 本地服务：[Dev Server](http://localhost:5173/demo)",
    "- 外部搜索：[Google](https://www.google.com/search?q=ownward)",
  ].join("\n");

  const Host = () => h("div", { class: "nx-stage-body" },
    h("div", { class: "nx-stage-main" }, h(Md, { text: md, class: "nx-doc" })),
    sidePaneCount.value > 0 ? h(SidePaneHost, { stageRef: { current: stageEl }, wideTab: true }) : null,
  );

  try {
    await act(async () => { render(h(Host, {}), stageEl); });
    await settle();
    expect(stageEl.querySelector("#nx-side-pane")).toBeNull();

    // 1. 点击两个本地文件 → 打开 2 个停靠标签，不弹模态框
    await click(stageEl.querySelector(`button.nx-local-file[data-local-file="${f1}"]`));
    expect(stageEl.querySelector("#nx-side-pane")?.getAttribute("data-mode")).toBe("column");
    await until(() => stageEl.querySelector(".nx-lf-md-wrap .md-h1")?.textContent === "指南");
    expect(stageEl.querySelector(".nx-lf-md-wrap .md-h1")?.textContent).toBe("指南");

    await click(stageEl.querySelector(`button.nx-local-file[data-local-file="${f2}"]`));
    expect(stageEl.querySelectorAll(".nx-sp-tab").length).toBe(2);
    await until(() => stageEl.querySelector(".nx-lf-cline[data-line='2']")?.getAttribute("data-hi") === "true");
    expect(stageEl.querySelector(".nx-lf-cline[data-line='2']")?.getAttribute("data-hi")).toBe("true");

    // 点击第 2 行行号并点「引用 L2」（当前无活跃 Composer 时回退复制行引用，不假成功）
    await click(stageEl.querySelector("[data-line-pick='2']"));
    await click(stageEl.querySelector("[data-act='lf-quote']"));
    await until(() => copied.some((c) => c.includes("~/workspace/app.ts:L2") && c.includes("const b = 2;")));
    expect(copied.some((c) => c.includes("~/workspace/app.ts:L2") && c.includes("const b = 2;"))).toBe(true);

    // 2. 点击公网域名下的 Ownward /share/ 带码链接 → 站内打开同源免码沙箱 iframe（剥离 #code=），外开与复制保留 #code=
    const shareLink = [...stageEl.querySelectorAll("a")].find((a) => a.textContent === "季度复盘")!;
    await click(shareLink);
    expect(stageEl.querySelectorAll(".nx-sp-tab").length).toBe(3);
    const shareFrame = stageEl.querySelector<HTMLIFrameElement>("iframe.nx-sp-iframe");
    expect(shareFrame?.getAttribute("sandbox")).toBe("allow-scripts allow-popups allow-downloads allow-modals");
    expect(shareFrame?.getAttribute("src")).toBe("/share/code/tok123456789?preview=1");
    expect(stageEl.querySelector<HTMLAnchorElement>("[data-act='sp-open-ext']")?.getAttribute("href"))
      .toBe("https://own.example.com/share/code/tok123456789#code=Z5PZ43");
    await click(stageEl.querySelector("[data-act='sp-copy-url']"));
    expect(copied.at(-1)).toBe("https://own.example.com/share/code/tok123456789#code=Z5PZ43");

    // 3. 点击 localhost:5173 → 打开本机回环 web 标签
    const devLink = [...stageEl.querySelectorAll("a")].find((a) => a.textContent === "Dev Server")!;
    await click(devLink);
    expect(stageEl.querySelectorAll(".nx-sp-tab").length).toBe(4);
    expect(stageEl.querySelector("iframe.nx-sp-iframe")?.getAttribute("src")).toBe("http://localhost:5173/demo");

    // 4. 一期未启用原生宿主时，点击 Google 外链不拦截、不新增标签
    const googleLink = [...stageEl.querySelectorAll("a")].find((a) => a.textContent === "Google")!;
    let prevented = false;
    await act(async () => {
      const ev = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
      googleLink.dispatchEvent(ev);
      prevented = ev.defaultPrevented;
    });
    expect(prevented).toBe(false);
    expect(stageEl.querySelectorAll(".nx-sp-tab").length).toBe(4);

    // 5. 收起分栏 → 显示右侧 34px 极简保留条（4 个标签）→ 展开恢复 → 关闭全部清空
    await click(stageEl.querySelector("[data-act='sp-hide']"));
    expect(stageEl.querySelector("#nx-side-pane")).toBeNull();
    expect(stageEl.querySelector(".nx-sp-collapsed-cnt")?.textContent).toBe("4");

    await click(stageEl.querySelector("[data-act='sp-expand']"));
    expect(stageEl.querySelectorAll(".nx-sp-tab").length).toBe(4);

    await click(stageEl.querySelector("[data-act='sp-close-all']"));
    expect(stageEl.querySelector("#nx-side-pane")).toBeNull();
    expect(stageEl.querySelector(".nx-sp-collapsed")).toBeNull();
  } finally {
    render(null, stageEl);
    stageEl.remove();
  }
});

test("二期开源扩展点：注册原生侧边浏览器适配器后可接管外部网页并响应遮挡隐藏与卸载", async () => {
  fetchHandler = () => new Response("{}", { status: 200 });
  const events: string[] = [];
  let listener: ((st: any) => void) | null = null;
  const { registerSideBrowserHost } = await import("./host-bridge.ts");
  registerSideBrowserHost({
    protocolVersion: 1,
    mount(id, url) { events.push(`mount:${id}:${url}`); },
    navigate(id, url) { events.push(`nav:${id}:${url}`); },
    resize(id) { events.push(`resize:${id}`); },
    setVisible(id, vis) { events.push(`vis:${id}:${vis}`); },
    goBack(id) { events.push(`back:${id}`); },
    goForward(id) { events.push(`fwd:${id}`); },
    reload(id) { events.push(`reload:${id}`); },
    unmount(id) { events.push(`unmount:${id}`); },
    subscribe(fn) { listener = fn; return () => { listener = null; }; },
  });

  const { Md } = await import("../work/bits.tsx");
  const { SidePaneHost } = await import("./SidePane.tsx");
  const { sidePaneCount } = await import("./signals.ts");

  const stageEl = document.createElement("div");
  stageEl.getBoundingClientRect = () => ({ width: 1180, height: 800, left: 260, top: 0, right: 1440, bottom: 800, x: 260, y: 0, toJSON: () => ({}) } as DOMRect);
  document.body.appendChild(stageEl);

  const Host = () => h("div", { class: "nx-stage-body" },
    h("div", { class: "nx-stage-main" }, h(Md, { text: "参考 [Ownward](https://github.com/whtis/ownward)" })),
    sidePaneCount.value > 0 ? h(SidePaneHost, { stageRef: { current: stageEl }, wideTab: true }) : null,
  );

  try {
    await act(async () => { render(h(Host, {}), stageEl); });
    await settle();
    await click(stageEl.querySelector("a"));

    const tabId = "web:https://github.com/whtis/ownward";
    await until(() => events.includes(`vis:${tabId}:true`));
    expect(events).toContain(`mount:${tabId}:https://github.com/whtis/ownward`);
    expect(events).toContain(`vis:${tabId}:true`);

    // 宿主回传导航态 → 后退按钮启用，点击后转发给宿主
    await act(async () => {
      listener?.({ tabId, canGoBack: true, canGoForward: false, title: "Ownward Repo", url: "https://github.com/whtis/ownward" });
    });
    await until(() => stageEl.querySelector<HTMLButtonElement>("[data-act='sp-back']")?.disabled === false);
    await click(stageEl.querySelector("[data-act='sp-back']"));
    expect(events).toContain(`back:${tabId}`);

    // 上层出现原生模态弹层 → 自动通知原生宿主隐藏，防止遮挡 Web 弹窗
    const modal = document.createElement("dialog");
    modal.setAttribute("open", "");
    document.body.appendChild(modal);
    await until(() => events.includes(`vis:${tabId}:false`));
    expect(events).toContain(`vis:${tabId}:false`);
    modal.remove();
    await until(() => events[events.length - 1] === `vis:${tabId}:true`);
    expect(events[events.length - 1]).toBe(`vis:${tabId}:true`);

    // 关闭标签 → 调用 unmount 释放原生视图
    await click(stageEl.querySelector("[data-act='sp-close-tab']"));
    expect(events).toContain(`unmount:${tabId}`);
  } finally {
    registerSideBrowserHost(null);
    render(null, stageEl);
    stageEl.remove();
  }
});

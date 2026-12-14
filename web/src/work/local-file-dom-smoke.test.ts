// 对话本地文件交互冒烟（happy-dom）：仅在正文原位将 file:// 链接转为行内可点击按钮（不在文末追加重复文件卡片），
// 点击就地预览（Markdown 渲染/源码、JSON 格式化/原文、压缩包下载卡）、
// 访达显示/默认应用打开/下载/一键复制路径、会话过期自动刷新一次与远程会话隐藏宿主机 GUI 动作。
import { beforeEach, expect, test } from "bun:test";
import { useDomHarness } from "../../test/dom-harness.ts";

const g = globalThis as any;
let fetchHandler: (url: string, init?: RequestInit) => Response | Promise<Response>;

const { h, render, act, settle: rawSettle, click: rawClick, calls, copied } = useDomHarness({
  url: "http://127.0.0.1:4517/?tab=work",
  clipboard: true,
  resetRouter: false,
  fetch: ({ url, init }) => fetchHandler(url, init),
});

beforeEach(async () => {
  calls.length = 0;
  copied.length = 0;
  const { closeLocalFile } = await import("./local-file-modal.ts");
  closeLocalFile();
  const { closeAllSideTabs } = await import("../side-pane/signals.ts");
  closeAllSideTabs();
  const { toastNow } = await import("../state/toast.ts");
  toastNow.value = null;
});

const settle = () => rawSettle(2, 30);
const click = async (el: Element | null) => {
  await rawClick(el, 30);
  await rawSettle(1, 30);
};

test("回复中的 file:// 链接仅生成行内按钮不追加文末重复列表，点击支持预览/源码/访达/打开/下载/复制路径", async () => {
  const mdPath = "/Users/dev/workspace/report.md";
  const jsonPath = "/tmp/metrics.json";
  const tarPath = "/Users/dev/workspace/dist/release.tar.gz";

  fetchHandler = (url, init) => {
    if (url.startsWith("/api/local-files/preview")) {
      const p = new URL(url, "http://127.0.0.1:4517").searchParams.get("path") || "";
      if (p.startsWith(mdPath)) {
        return new Response(JSON.stringify({
          ok: true,
          mode: "markdown",
          info: {
            path: mdPath, displayPath: "~/workspace/report.md", name: "report.md", dir: "~/workspace",
            ext: "MD", kind: "markdown", mime: "text/markdown; charset=utf-8", bytes: 42, mtime: 1796973400000,
            isDirectory: false, canPreview: true, canDownload: true, canReveal: true, canOpen: true, lineStart: 2, lineEnd: 2,
          },
          content: "# 交付报告\n\n关键指标达标。",
          truncated: false, totalBytes: 42, shownBytes: 42,
        }), { status: 200 });
      }
      if (p.startsWith(jsonPath)) {
        return new Response(JSON.stringify({
          ok: true,
          mode: "json",
          info: {
            path: jsonPath, displayPath: "/tmp/metrics.json", name: "metrics.json", dir: "/tmp",
            ext: "JSON", kind: "json", mime: "application/json; charset=utf-8", bytes: 20, mtime: 1796973400000,
            isDirectory: false, canPreview: true, canDownload: true, canReveal: true, canOpen: true,
          },
          content: "{\"passed\":12,\"failed\":0}",
          truncated: false, totalBytes: 20, shownBytes: 20,
        }), { status: 200 });
      }
      if (p.startsWith(tarPath)) {
        return new Response(JSON.stringify({
          ok: true,
          mode: "binary",
          info: {
            path: tarPath, displayPath: "~/workspace/dist/release.tar.gz", name: "release.tar.gz", dir: "~/workspace/dist",
            ext: "TAR.GZ", kind: "archive", mime: "application/octet-stream", bytes: 204800, mtime: 1796973400000,
            isDirectory: false, canPreview: false, canDownload: true, canReveal: true, canOpen: true,
          },
        }), { status: 200 });
      }
    }
    if (url.startsWith("/api/local-files/info")) {
      return new Response(JSON.stringify({
        ok: true,
        info: {
          path: tarPath, displayPath: "~/workspace/dist/release.tar.gz", name: "release.tar.gz", dir: "~/workspace/dist",
          ext: "TAR.GZ", kind: "archive", mime: "application/octet-stream", bytes: 204800, mtime: 1796973400000,
          isDirectory: false, canPreview: false, canDownload: true, canReveal: true, canOpen: true,
        },
      }), { status: 200 });
    }
    if (url === "/api/local-files/reveal" && init?.method === "POST") {
      return new Response(JSON.stringify({ ok: true, msg: "已在访达中显示" }), { status: 200 });
    }
    if (url === "/api/local-files/open" && init?.method === "POST") {
      return new Response(JSON.stringify({ ok: true, msg: "已用默认应用打开" }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: false, msg: "unexpected" }), { status: 404 });
  };

  const { Md } = await import("./bits.tsx");
  const { SidePaneHost } = await import("../side-pane/SidePane.tsx");
  const { sidePaneCount } = await import("../side-pane/signals.ts");
  const { htmlToMd } = await import("../share/text.ts");

  const reply = [
    "构建完成：",
    `- 报告：[report.md](file://${mdPath}#L2)`,
    `- 指标：file://${jsonPath}`,
    `- 压缩包：[release.tar.gz](file://${tarPath})`,
  ].join("\n");

  const root = document.createElement("div");
  root.getBoundingClientRect = () => ({ width: 1200, height: 800, left: 0, top: 0, right: 1200, bottom: 800, x: 0, y: 0, toJSON: () => ({}) } as DOMRect);
  document.body.appendChild(root);
  const Host = () => h("div", {}, h(Md, { text: reply, class: "nx-doc" }), sidePaneCount.value > 0 ? h(SidePaneHost, { stageRef: { current: root }, wideTab: true }) : null);
  try {
    await act(async () => { render(h(Host, {}), root); });
    await settle();

    // 仅生成行内按钮，不在正文底部追加重复文件卡片条
    expect(root.querySelectorAll("button.nx-local-file").length).toBe(3);
    expect(root.querySelector(".nx-lf-strip")).toBeNull();

    // 分享卡片提取文本：保留文件名、不漏本地路径
    const shared = htmlToMd(root.querySelector(".nx-md")!);
    expect(shared).toContain("`report.md`");
    expect(shared).not.toContain("/Users/dev");

    // 点击行内 report.md#L2 -> 在右侧分栏打开并默认切到源码高亮第 2 行，可切回渲染视图
    await click(root.querySelector(`button.nx-local-file[data-local-file="${mdPath}"]`));
    expect(root.querySelector("#nx-side-pane")).not.toBeNull();
    expect(root.querySelector(".nx-lf-cline[data-line='2']")?.getAttribute("data-hi")).toBe("true");
    await click([...root.querySelectorAll("#nx-side-pane .nx-segctl button")].find((b) => b.textContent === "渲染") || null);
    expect(root.querySelector(".nx-lf-md-wrap .md-h1")?.textContent).toBe("交付报告");

    // 点击分栏内「默认应用打开」「在访达中显示」「复制路径」
    await click(root.querySelector("#nx-side-pane [data-act='lf-open']"));
    expect(calls.some((c) => c.url === "/api/local-files/open" && c.body?.path === mdPath)).toBe(true);
    await click(root.querySelector("#nx-side-pane [data-act='lf-reveal']"));
    expect(calls.some((c) => c.url === "/api/local-files/reveal" && c.body?.path === mdPath)).toBe(true);
    await click(root.querySelector("#nx-side-pane [data-act='lf-copy']"));
    expect(copied).toContain(mdPath);

    // 点击裸链接 metrics.json -> 格式化 JSON 预览（第 2 个标签）
    await click(root.querySelector(`button.nx-local-file[data-local-file="${jsonPath}"]`));
    expect(root.querySelectorAll(".nx-sp-tab").length).toBe(2);
    expect(root.querySelector(".nx-lf-code")?.textContent).toContain(`"passed": 12`);

    // 点击 release.tar.gz -> 压缩包详情卡（下载为主按钮），点下载先查 /info 再触发下载
    await click(root.querySelector(`button.nx-local-file[data-local-file="${tarPath}"]`));
    expect(root.querySelectorAll(".nx-sp-tab").length).toBe(3);
    expect(root.querySelector("#nx-side-pane [data-act='lf-download']")?.classList.contains("primary")).toBe(true);
    expect(root.querySelector(".nx-lf-state-msg")?.textContent).toContain("下载");

    calls.length = 0;
    await click(root.querySelector("#nx-side-pane [data-act='lf-download']"));
    expect(calls.some((c) => c.url.startsWith("/api/local-files/info"))).toBe(true);
  } finally {
    render(null, root);
    root.remove();
  }
});

test("会话过期（401 SESSION_EXPIRED）自动同源刷新 / 重试一次；敏感文件被拒时如实提示", async () => {
  let infoAttempts = 0;
  fetchHandler = (url) => {
    if (url === "/") return new Response("<!doctype html>", { status: 200 });
    if (url.startsWith("/api/local-files/preview") && url.includes("retry.md")) {
      infoAttempts++;
      if (infoAttempts === 1) {
        return new Response(JSON.stringify({ ok: false, code: "SESSION_EXPIRED", msg: "页面会话已失效，请刷新工作台后重试" }), { status: 401 });
      }
      return new Response(JSON.stringify({
        ok: true, mode: "text",
        info: {
          path: "/tmp/retry.md", displayPath: "/tmp/retry.md", name: "retry.md", dir: "/tmp",
          ext: "MD", kind: "text", mime: "text/plain", bytes: 5, mtime: 1796973400000,
          isDirectory: false, canPreview: true, canDownload: true, canReveal: true, canOpen: true,
        },
        content: "ok-v2", truncated: false, totalBytes: 5, shownBytes: 5,
      }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: false, code: "SENSITIVE_PATH", msg: "出于安全边界，禁止读取环境变量密钥文件（.env）" }), { status: 403 });
  };

  const { LocalFileDialog } = await import("./LocalFileDialog.tsx");
  const { openLocalFile, localFileModal } = await import("./local-file-modal.ts");

  const root = document.createElement("div");
  document.body.appendChild(root);
  const Host = () => (localFileModal.value ? h(LocalFileDialog, {}) : null);

  try {
    await act(async () => { openLocalFile("/tmp/retry.md", { modal: true }); render(h(Host, {}), root); });
    await settle();
    expect(infoAttempts).toBe(2);
    expect(calls.some((c) => c.url === "/")).toBe(true);
    expect(root.querySelector(".nx-lf-code")?.textContent).toContain("ok-v2");

    await act(async () => { openLocalFile("/Users/dev/workspace/.env", { modal: true }); });
    await settle();
    expect(root.querySelector(".nx-lf-state[data-tone='bad'] .nx-lf-state-msg")?.textContent).toContain(".env");
  } finally {
    render(null, root);
    root.remove();
  }
});

test("远程会话自动隐藏宿主机本地动作（打开 / 访达），保留预览、下载与复制路径", async () => {
  const savedBridge = g.window.__ownwardDesktop;
  g.window.__ownwardDesktop = { isDesktop: true, isRemote: true, mode: "remote" };
  fetchHandler = (url) => {
    if (url.startsWith("/api/local-files/preview")) {
      return new Response(JSON.stringify({
        ok: true,
        mode: "binary",
        info: {
          path: "/tmp/bundle.zip", displayPath: "/tmp/bundle.zip", name: "bundle.zip", dir: "/tmp",
          ext: "ZIP", kind: "archive", mime: "application/octet-stream", bytes: 1024, mtime: 1796973400000,
          isDirectory: false, canPreview: false, canDownload: true, canReveal: true, canOpen: true,
        },
      }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: false, msg: "unexpected" }), { status: 404 });
  };
  const { Md } = await import("./bits.tsx");
  const { SidePaneHost } = await import("../side-pane/SidePane.tsx");
  const { sidePaneCount } = await import("../side-pane/signals.ts");
  const root = document.createElement("div");
  root.getBoundingClientRect = () => ({ width: 1200, height: 800, left: 0, top: 0, right: 1200, bottom: 800, x: 0, y: 0, toJSON: () => ({}) } as DOMRect);
  document.body.appendChild(root);
  const Host = () => h("div", {}, h(Md, { text: "见 [bundle.zip](file:///tmp/bundle.zip)" }), sidePaneCount.value > 0 ? h(SidePaneHost, { stageRef: { current: root }, wideTab: true }) : null);
  try {
    await act(async () => { render(h(Host, {}), root); });
    await settle();
    expect(root.querySelector(".nx-lf-strip")).toBeNull();
    await click(root.querySelector(`button.nx-local-file[data-local-file="/tmp/bundle.zip"]`));
    expect(root.querySelector("#nx-side-pane [data-act='lf-open']")).toBeNull();
    expect(root.querySelector("#nx-side-pane [data-act='lf-reveal']")).toBeNull();
    expect(root.querySelector("#nx-side-pane [data-act='lf-download']")).not.toBeNull();
    expect(root.querySelector("#nx-side-pane [data-act='lf-copy']")).not.toBeNull();
  } finally {
    g.window.__ownwardDesktop = savedBridge;
    render(null, root);
    root.remove();
  }
});

test("Windows 宿主机（platform=win32）将本地文件管理器文案切换为「资源管理器」", async () => {
  const { daemonState } = await import("../state.ts");
  const prevState = daemonState.value;
  daemonState.value = { now: "", pid: 1, queue: 0, platform: "win32" };
  fetchHandler = (url) => {
    if (url.startsWith("/api/local-files/preview")) {
      return new Response(JSON.stringify({
        ok: true,
        mode: "binary",
        info: {
          path: "C:/work/out.zip", displayPath: "~/work/out.zip", name: "out.zip", dir: "~/work",
          ext: "ZIP", kind: "archive", mime: "application/octet-stream", bytes: 512, mtime: 1796973400000,
          isDirectory: false, canPreview: false, canDownload: true, canReveal: true, canOpen: true,
        },
      }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: false, msg: "unexpected" }), { status: 404 });
  };
  const { Md } = await import("./bits.tsx");
  const { SidePaneHost } = await import("../side-pane/SidePane.tsx");
  const { sidePaneCount } = await import("../side-pane/signals.ts");
  const root = document.createElement("div");
  root.getBoundingClientRect = () => ({ width: 1200, height: 800, left: 0, top: 0, right: 1200, bottom: 800, x: 0, y: 0, toJSON: () => ({}) } as DOMRect);
  document.body.appendChild(root);
  const Host = () => h("div", {}, h(Md, { text: "见 [out.zip](file:///C:/work/out.zip)" }), sidePaneCount.value > 0 ? h(SidePaneHost, { stageRef: { current: root }, wideTab: true }) : null);
  try {
    await act(async () => { render(h(Host, {}), root); });
    await settle();
    await click(root.querySelector(`button.nx-local-file[data-local-file="C:/work/out.zip"]`));
    expect(root.querySelector("#nx-side-pane [data-act='lf-reveal']")?.textContent).toBe("在资源管理器中显示");
    expect(root.querySelector("#nx-side-pane .nx-lf-state-msg")?.textContent).toContain("资源管理器");
  } finally {
    daemonState.value = prevState;
    render(null, root);
    root.remove();
  }
});

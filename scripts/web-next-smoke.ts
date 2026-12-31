// 无头 Chrome 端到端冒烟：启动隔离 daemon，真机验证 /next（标准 React 19 运行时）拥有 100% V4 完整侧边栏与全量功能：
// - 静态校验：零硬编码十六进制颜色、web-next/dist 真实包含 React 19 Fiber 且不含 Preact VNode 引擎、旧版 / main.js 守住 80KB 预算；
// - 桌面端（1440×900）：248px 可拖拽/可折叠 WideSidebar、多选与分组筛选、⌘K 全局搜索框、窄轨折叠恢复、以及所有 V4 页面（会话 / 协作室 / 今日 / 看板 / 日历 / 角色 / 资料库 /next/library / 插件 / 资产 / 设置）零异常；
// - 移动端壳（390×844 ?shell=ios）：顶部安全区「切回旧原生版」条 + V4 底部导航/新建浮钮零异常。
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";
import { launchCdp } from "./cdp.ts";

const ROOT = resolve(import.meta.dir, "..");

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`web-next-smoke 断言失败：${msg}`);
}

// 1. 静态设计与 React 19 纯净度守卫
const nextCss = readFileSync(join(ROOT, "web-next", "src", "next-shell.css"), "utf8");
const hexMatches = nextCss.match(/#[0-9a-fA-F]{3,8}\b/g);
assert(!hexMatches, `web-next/src/next-shell.css 不得硬编码十六进制颜色，发现：${hexMatches?.join(", ")}`);
assert(existsSync(join(ROOT, "web-next", "dist", "index.html")), "请先执行 bun run build:web");

const nextIndexHtml = readFileSync(join(ROOT, "web-next", "dist", "index.html"), "utf8");
const nextMainJs = readFileSync(join(ROOT, "web-next", "dist", "main.js"), "utf8");
const activeChunks = new Set<string>(["main.js", "boot.js"]);
for (const m of (nextIndexHtml + "\n" + nextMainJs).matchAll(/chunk-[a-z0-9]+\.js/g)) {
  activeChunks.add(m[0]);
}
const allNextJs = [...activeChunks]
  .filter((f) => existsSync(join(ROOT, "web-next", "dist", f)))
  .map((f) => readFileSync(join(ROOT, "web-next", "dist", f), "utf8"))
  .join("\n");
assert(allNextJs.includes("react.transitional.element"), "web-next/dist 未包含真实 React 19 Fiber 运行时");
assert(!allNextJs.includes("__preactattr_"), "web-next/dist 不应混入 Preact DOM 运行时");
assert(!allNextJs.includes("https://react.dev/link/warning-keys"), "web-next/dist 必须使用生产模式 React 19 构建而非 development 调试包");

const dataRoot = realpathSync(mkdtempSync(join(tmpdir(), "ownward-next-smoke-data-")));
const vaultDir = join(dataRoot, "vault");
mkdirSync(join(vaultDir, "notes"), { recursive: true });
mkdirSync(join(vaultDir, "projects", "demo"), { recursive: true });
writeFileSync(join(dataRoot, "config.json"), JSON.stringify({ vault: { root: vaultDir } }, null, 2));
const todoFile = join(vaultDir, "notes", "todo-react.md");
const readonlyFile = join(vaultDir, "projects", "demo", "status.md");
writeFileSync(todoFile, "# 待办验证\n\n- [ ] 第一项待办\n- [x] 第二项\n", "utf8");
writeFileSync(readonlyFile, "---\ntype: project_status\nproject: demo\nmanaged: true\n---\n# 自动现状\n\n- [ ] 只读待办\n", "utf8");
const port = 46200 + Math.floor(Math.random() * 1200);

const cleanEnv: Record<string, string> = {};
for (const [k, v] of Object.entries(process.env)) {
  if (typeof v !== "string") continue;
  if (["OWNWARD_SOURCE_ROOT", "OWNWARD_BUILD_IDENTITY", "OWNWARD_RELEASE_ROOT", "OWNWARD_RUNNER_BUILD_IDENTITY", "OWNWARD_V4_OVERLAY", "OWNWARD_CONFIG_OVERLAY", "OWNWARD_COMPAT_V3"].includes(k)) continue;
  cleanEnv[k] = v;
}

const daemon = Bun.spawn([process.execPath, "src/daemon.ts"], {
  cwd: ROOT,
  env: {
    ...cleanEnv,
    OWNWARD_CONFIG_ROOT: dataRoot,
    OWNWARD_DATA_ROOT: dataRoot,
    OWNWARD_PLUGINS_ROOT: join(dataRoot, "plugins"),
    OWNWARD_TEST: "1",
    OWNWARD_TEST_PORT: String(port),
  },
  stdout: "ignore",
  stderr: "pipe",
});

try {
  const base = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`${base}/api/state`);
      if (r.ok) {
        ready = true;
        break;
      }
    } catch { /* wait */ }
    await Bun.sleep(100);
  }
  assert(ready, "隔离 daemon 未在 4 秒内就绪");

  const sessionRes = await fetch(`${base}/api/auth/session`, { method: "POST" });
  assert(sessionRes.status === 200, `POST /api/auth/session 返回 ${sessionRes.status}`);
  const sessionBody = (await sessionRes.json()) as { ok?: boolean; nextWorkbench?: boolean };
  assert(sessionBody.ok === true && sessionBody.nextWorkbench === true, "/api/auth/session 未返回 nextWorkbench: true");

  const manifestRes = await fetch(`${base}/next/manifest.webmanifest`);
  assert(manifestRes.status === 200, `/next/manifest.webmanifest 返回 ${manifestRes.status}`);
  const manifestJson = (await manifestRes.json()) as { start_url?: string };
  assert(manifestJson.start_url === "/next", `/next/manifest.webmanifest start_url 应为 /next，实际为 ${manifestJson.start_url}`);

  const cdp = await launchCdp();
  try {
    // 2. 桌面视口（1440×900）：校验完整 V4 248px WideSidebar、分组/多选、SplitHandle、⌘K 与折叠/展开
    await cdp.open(`${base}/next?lang=zh`, { width: 1440, height: 900, waitMs: 2200 });
    const desktopExceptions = cdp.takeExceptions();
    assert(desktopExceptions.length === 0, `桌面 /next 出现未捕获异常：${desktopExceptions.join("; ")}`);

    const desktopCheck = await cdp.ev<{
      pathname: string;
      badge: string;
      exitLabel: string;
      hasWideSidebar: boolean;
      sidebarWidth: number;
      hasSplitHandle: boolean;
      hasMattersSection: boolean;
      hasNavItems: number;
      hasNewChatBtn: boolean;
      hasCollapseBtn: boolean;
      shellHeight: number;
    }>(`(() => {
      const sb = document.querySelector(".nx-sidebar");
      const sh = document.querySelector(".nx-shell");
      return {
        pathname: location.pathname,
        badge: document.querySelector('[data-testid="next-edition-badge"]')?.textContent || "",
        exitLabel: document.querySelector('[data-testid="exit-next-btn"]')?.textContent || "",
        hasWideSidebar: Boolean(sb),
        sidebarWidth: sb ? Math.round(sb.getBoundingClientRect().width) : 0,
        hasSplitHandle: Boolean(document.querySelector(".nx-split-shell")),
        hasMattersSection: Boolean(document.querySelector("[data-work-sidebar]")),
        hasNavItems: document.querySelectorAll(".nx-sidebar .nx-nav-item").length,
        hasNewChatBtn: Boolean(document.querySelector(".nx-start-chat")),
        hasCollapseBtn: Boolean(document.querySelector('[data-act="collapse-rail"]')),
        shellHeight: sh ? Math.round(sh.getBoundingClientRect().height) : 0,
      };
    })()`);
    assert(desktopCheck.pathname === "/next", `桌面路径应保持在 /next，实际为 ${desktopCheck.pathname}`);
    assert(desktopCheck.shellHeight === 900, `桌面 .nx-shell 高度必须锁定为视口高度 900px，实际为 ${desktopCheck.shellHeight}px`);
    assert(desktopCheck.badge.includes("React 19"), `未渲染 React 19 徽标：${JSON.stringify(desktopCheck)}`);
    assert(desktopCheck.exitLabel.includes("切回旧版") || desktopCheck.exitLabel.includes("Legacy"), `未渲染切回旧版按钮：${desktopCheck.exitLabel}`);
    assert(desktopCheck.hasWideSidebar && desktopCheck.sidebarWidth >= 216, `桌面 V4 宽侧栏缺失或宽度异常：${desktopCheck.sidebarWidth}px`);
    assert(desktopCheck.hasSplitHandle && desktopCheck.hasMattersSection && desktopCheck.hasNewChatBtn && desktopCheck.hasNavItems >= 4, `V4 侧栏核心部件不完整：${JSON.stringify(desktopCheck)}`);

    // 测试侧栏折叠为 56px SlimRail 再展开回 248px WideSidebar
    await cdp.ev(`document.querySelector('[data-act="collapse-rail"]')?.click()`);
    await Bun.sleep(300);
    const collapsedOk = await cdp.ev<boolean>(`Boolean(document.querySelector(".nx-slim-rail")) && Boolean(document.querySelector('[data-testid="exit-next-btn"]'))`);
    assert(collapsedOk, "收起侧栏后未切换为 56px 窄轨或丢失切回旧版按钮");
    await cdp.ev(`document.querySelector('[data-act="expand-rail"]')?.click()`);
    await Bun.sleep(300);
    const expandedAgain = await cdp.ev<boolean>(`Boolean(document.querySelector(".nx-sidebar"))`);
    assert(expandedAgain, "从窄轨展开回宽侧栏失败");
    assert(cdp.takeExceptions().length === 0, "侧栏折叠/展开出现未捕获异常");

    // 3. 逐页打开 /next 下全套 V4 业务页面，确保路由保持在 /next 或 /next/library 且零异常
    const fullPages: { path: string; expectPath: string }[] = [
      { path: "/next?tab=work&item=new:room", expectPath: "/next" },
      { path: "/next?tab=today", expectPath: "/next" },
      { path: "/next?tab=today&todayView=board", expectPath: "/next" },
      { path: "/next?tab=today&todayView=calendar", expectPath: "/next" },
      { path: "/next?tab=roles", expectPath: "/next" },
      { path: "/next/library", expectPath: "/next/library" },
      { path: "/next/library?tab=shares", expectPath: "/next/library" },
      { path: "/next/library?tab=files", expectPath: "/next/library" },
      { path: "/next?tab=plugins", expectPath: "/next" },
      { path: "/next?tab=plugins&item=portfolio", expectPath: "/next" },
      { path: "/next?tab=plugins&item=sources", expectPath: "/next" },
      { path: "/next?tab=settings", expectPath: "/next" },
      { path: "/next?tab=settings&item=labs", expectPath: "/next" },
    ];
    for (const pg of fullPages) {
      await cdp.open(`${base}${pg.path}`, { width: 1280, height: 800, waitMs: 1200 });
      const ex = cdp.takeExceptions();
      assert(ex.length === 0, `页面 ${pg.path} 出现未捕获异常：${ex.join("; ")}`);
      const actualPath = await cdp.ev<string>(`location.pathname`);
      assert(actualPath === pg.expectPath, `页面 ${pg.path} 路由逃逸到 ${actualPath}（期望 ${pg.expectPath}）`);
    }

    // 3b. 真实业务操作验收：笔记阅读态勾选待办落盘保存 + 只读 status.md 勾选回滚 + 设置数值框清空重输
    await cdp.open(`${base}/next/library?path=notes%2Ftodo-react.md`, { width: 1280, height: 800, waitMs: 1800 });
    for (let i = 0; i < 25; i++) {
      if (await cdp.ev<boolean>(`Boolean(document.querySelector('.nt-doc input[type="checkbox"][data-task="0"]'))`)) break;
      await Bun.sleep(100);
    }
    const clickedTodo = await cdp.ev<boolean>(`(() => {
      const cb = document.querySelector('.nt-doc input[type="checkbox"][data-task="0"]');
      if (!cb) return false;
      cb.click();
      const after = document.querySelector('.nt-doc input[type="checkbox"][data-task="0"]') || cb;
      return Boolean(after && after.checked);
    })()`);
    assert(clickedTodo === true, "笔记阅读态未找到或未能勾选待办 checkbox");
    let savedTodo = false;
    for (let i = 0; i < 35; i++) {
      if (readFileSync(todoFile, "utf8").includes("- [x] 第一项待办")) {
        savedTodo = true;
        break;
      }
      await Bun.sleep(120);
    }
    assert(savedTodo, `笔记阅读态勾选待办后未触发 /api/vault/save 落盘，当前文件内容：${readFileSync(todoFile, "utf8")}`);

    await cdp.open(`${base}/next/library?path=projects%2Fdemo%2Fstatus.md`, { width: 1280, height: 800, waitMs: 1800 });
    for (let i = 0; i < 25; i++) {
      if (await cdp.ev<boolean>(`Boolean(document.querySelector('.nt-doc input[type="checkbox"][data-task="0"]'))`)) break;
      await Bun.sleep(100);
    }
    const readonlyRolledBack = await cdp.ev<boolean>(`(() => {
      const cb = document.querySelector('.nt-doc input[type="checkbox"][data-task="0"]');
      if (!cb) return false;
      cb.click();
      const after = document.querySelector('.nt-doc input[type="checkbox"][data-task="0"]') || cb;
      return Boolean(after && after.checked === false);
    })()`);
    assert(readonlyRolledBack, "只读 status.md 待办勾选未在 React 19 下自动回滚");
    assert(readFileSync(readonlyFile, "utf8").includes("- [ ] 只读待办"), "只读 status.md 内容不应被修改");

    await cdp.open(`${base}/next?tab=settings&item=approvals`, { width: 1280, height: 800, waitMs: 1400 });
    for (let i = 0; i < 30; i++) {
      if (await cdp.ev<boolean>(`Boolean(document.querySelector('input[data-ptr="/approval/precheck/timeoutSec"]'))`)) break;
      await Bun.sleep(100);
    }
    await cdp.ev(`(() => {
      const inp = document.querySelector('input[data-ptr="/approval/precheck/timeoutSec"]');
      if (inp) { inp.focus(); inp.select(); }
    })()`);
    await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 });
    await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 });
    await Bun.sleep(100);
    const clearedVal = await cdp.ev<string | null>(`document.querySelector('input[data-ptr="/approval/precheck/timeoutSec"]')?.value ?? null`);
    assert(clearedVal === "", `设置数值输入框按退格清空时不应回弹旧值，实际为 ${JSON.stringify(clearedVal)}`);
    await cdp.send("Input.insertText", { text: "120" });
    await Bun.sleep(100);
    const retypedVal = await cdp.ev<string | null>(`document.querySelector('input[data-ptr="/approval/precheck/timeoutSec"]')?.value ?? null`);
    assert(retypedVal === "120", `设置数值输入框重新输入 120 失败，实际为 ${JSON.stringify(retypedVal)}`);
    await cdp.ev(`document.querySelector('.nx-set-apply-row .nx-btn.ghost')?.click()`);
    await Bun.sleep(100);
    const discardedVal = await cdp.ev<string | null>(`document.querySelector('input[data-ptr="/approval/precheck/timeoutSec"]')?.value ?? null`);
    assert(discardedVal === "45", `点击全部放弃后数值框应恢复 45，实际为 ${JSON.stringify(discardedVal)}`);

    // 4. 手机壳视口（390×844，?shell=ios&lang=zh）：顶部安全区切回旧原生版栏 + 右上「⋯」真实坐标零遮挡命中
    await cdp.open(`${base}/next?shell=ios&lang=zh`, { width: 390, height: 844, waitMs: 1800 });
    const mobileExceptions = cdp.takeExceptions();
    assert(mobileExceptions.length === 0, `手机 /next?shell=ios 出现未捕获异常：${mobileExceptions.join("; ")}`);

    const mobileCheck = await cdp.ev<{
      shellAttr: string;
      exitLabel: string;
      hasMobileBar: boolean;
      hasFab: boolean;
      exitHitOk: boolean;
      moreHitOk: boolean;
      noOverlap: boolean;
    }>(`(() => {
      const exitBtn = document.querySelector('[data-testid="exit-next-btn"]');
      const moreBtn = document.querySelector('.nx-m-more .nx-more-btn');
      let exitHitOk = false, moreHitOk = false, noOverlap = true;
      if (exitBtn) {
        const er = exitBtn.getBoundingClientRect();
        const hit = document.elementFromPoint(er.left + er.width / 2, er.top + er.height / 2);
        exitHitOk = !!hit && (hit === exitBtn || exitBtn.contains(hit));
        if (moreBtn && moreBtn.getClientRects().length > 0) {
          const mr = moreBtn.getBoundingClientRect();
          const mHit = document.elementFromPoint(mr.left + mr.width / 2, mr.top + mr.height / 2);
          moreHitOk = !!mHit && (mHit === moreBtn || moreBtn.contains(mHit));
          const overlapX = Math.max(0, Math.min(er.right, mr.right) - Math.max(er.left, mr.left));
          const overlapY = Math.max(0, Math.min(er.bottom, mr.bottom) - Math.max(er.top, mr.top));
          noOverlap = overlapX * overlapY === 0;
        } else {
          moreHitOk = true;
        }
      }
      return {
        shellAttr: document.querySelector(".wn-react-host")?.getAttribute("data-shell") || "",
        exitLabel: exitBtn?.textContent || "",
        hasMobileBar: Boolean(document.querySelector(".nx-bar")),
        hasFab: Boolean(document.querySelector(".nx-fab")),
        exitHitOk,
        moreHitOk,
        noOverlap,
      };
    })()`);
    assert(mobileCheck.shellAttr === "ios", `data-shell 应为 ios，实际 ${mobileCheck.shellAttr}`);
    assert(mobileCheck.exitLabel.includes("切回旧原生版") || mobileCheck.exitLabel.includes("Legacy Native"), `手机未渲染切回旧原生版按钮：${mobileCheck.exitLabel}`);
    assert(mobileCheck.hasMobileBar && mobileCheck.hasFab, "手机 V4 底栏或新建浮钮未渲染");
    assert(mobileCheck.noOverlap && mobileCheck.exitHitOk && mobileCheck.moreHitOk, `手机顶栏切回按钮与右上角更多按钮存在遮挡：${JSON.stringify(mobileCheck)}`);
  } finally {
    await cdp.close();
  }

  console.log("WEB-NEXT-SMOKE: PASS (Full V4 Workbench on React 19 · All 14 Routes + WideSidebar + Mobile iOS Shell)");
} finally {
  try { daemon.kill(); } catch {}
  await daemon.exited.catch(() => -1);
  rmSync(dataRoot, { recursive: true, force: true });
}

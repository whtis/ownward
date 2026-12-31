// 预发布冒烟：无头 Chrome 把工作台（/ = 前端 web/，旧 web 已在 V3 删掉）每一页打开一遍，抓页面脚本没接住的异常（Uncaught / Uncaught (in promise)）
// 和加载失败的资源（404/500 的脚本、样式、接口）。verify.sh 只做语法检查和接口探活，
// 「某个 tab 一打开就抛异常、页面白着」这类问题只有真把页面跑起来才看得见。
//
// 用法：bun scripts/stage-smoke.ts http://127.0.0.1:4519   （全部通过退出 0，否则 1）
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { launchCdp } from "./cdp.ts";
import { draftModelCheck } from "./stage-model-smoke.ts";

const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
/** 要冒烟的整页（label 只用于报告和独立 profile 目录名） */
// W2：主助手对话一页；「全部」模式一页（随便问的新对话只在「全部」里有行，打开它列表就切到「全部」——列表模式不进地址，只能这样带进去）
export const SMOKE_PAGES: { label: string; path: string }[] = [{ label: "next", path: "/" }, { label: "next-work", path: "/?tab=work" },
  { label: "next-assistant", path: "/?tab=work&item=assistant" },
  { label: "next-room-new", path: "/?tab=work&item=new:room" },
  { label: "next-workflow", path: "/?tab=work&item=new:workflow" },
  { label: "next-work-library", path: "/?tab=work&item=work-library" },
  { label: "next-today", path: "/?tab=today" }, { label: "next-board", path: "/?tab=today&todayView=board" }, { label: "next-calendar", path: "/?tab=today&todayView=calendar" }, { label: "next-calendar-month", path: "/?tab=today&todayView=calendar&calendarView=month" }, { label: "next-settings", path: "/?tab=settings" },
  { label: "next-settings-general", path: "/?tab=settings&item=general" },
  { label: "next-settings-labs", path: "/?tab=settings&item=labs" },
  { label: "next-settings-status", path: "/?tab=settings&item=status" },
  { label: "next-plugins", path: "/?tab=plugins" }, { label: "next-plugins-views", path: "/?tab=plugins&item=views" }, { label: "next-portfolio", path: "/?tab=plugins&item=portfolio" }, { label: "next-insights", path: "/?tab=plugins&item=insights" }, { label: "next-sources", path: "/?tab=plugins&item=sources" }, { label: "next-notes", path: "/notes" }, { label: "next-library", path: "/library" }, { label: "next-library-files", path: "/library?tab=files" }, { label: "next-library-shares", path: "/library?tab=shares" }, { label: "next-roles", path: "/?tab=roles" }, { label: "next-role-management", path: "/?tab=work&item=roles" },
  { label: "react-unified-work", path: "/next" }, { label: "react-unified-today", path: "/next?tab=today" }, { label: "react-unified-calendar", path: "/next?tab=today&todayView=calendar" }, { label: "react-unified-roles", path: "/next?tab=roles" }, { label: "react-unified-library", path: "/next/library" }, { label: "react-unified-plugins", path: "/next?tab=plugins" }, { label: "react-unified-settings", path: "/next?tab=settings" }, { label: "react-unified-ios", path: "/next?shell=ios" }];

/** 「一件事」页要一个真实存在的 id：取被测 daemon 看板上的第一张卡（任务 / 线程优先，它们有会话可拉）；看板空着就不测这一页 */
export async function smokeItemPage(base: string): Promise<{ label: string; path: string } | null> {
  const r = await fetch(`${base}/api/work/items`).then((x) => x.json()).catch(() => null) as { items?: { id: string; kind: string }[] } | null;
  const items = r?.items || [];
  const it = items.find((x) => x.kind === "task" || x.kind === "thread") || items[0];
  return it ? { label: "next-item", path: `/?tab=work&item=${encodeURIComponent(it.id)}&view=chat` } : null;
}

/** 带审批卡的对话页：契约快照 / dev-next 预置的那条 pending Decision（20261104-ctap，git push origin master）。
 *  只在被测 daemon 上真有这件事时才测（生产数据的预发布没有这条预置，硬测会 404 误报） */
export const APPROVAL_ITEM = "20261104-ctap";
export async function smokeApprovalPage(base: string): Promise<{ label: string; path: string } | null> {
  const ok = await fetch(`${base}/api/work/items/${APPROVAL_ITEM}`).then((r) => r.ok).catch(() => false);
  return ok ? { label: "next-approval", path: `/?tab=work&item=${APPROVAL_ITEM}&view=chat` } : null;
}

/** 从 Chrome 的 stderr 日志里挑出算作失败的 console 行（--enable-logging=stderr 会把页面 console 打成 INFO:CONSOLE） */
export function consoleFailures(stderr: string): string[] {
  const out: string[] = [];
  for (const line of stderr.split("\n")) {
    const m = /:CONSOLE(?::\d+)?\]\s*"(.*)",\s*source:\s*([^\s(]\S*)?/.exec(line);   // source 为空时后面紧跟的是 (行号)
    if (!m) continue;
    if (/^Uncaught\b/.test(m[1]) || /^Failed to load resource\b/.test(m[1])) out.push(`${m[1]}${m[2] ? `  (${m[2]})` : ""}`);
  }
  return [...new Set(out)];
}

export async function loadPage(base: string, path: string, tab: string, root: string, settleMs = 8_000, maxMs = 40_000) {
  // 不用 --dump-dom：工作台常开一条 SSE，--virtual-time-budget 要等网络空闲才推进虚拟时间，永远等不到头；
  // 加 --timeout 又会在 load 事件一到就吐 DOM，异步渲染里的异常还没发生。冒烟只要「有没有报错」——
  // 打开页面实打实跑，再结束 Chrome 读它的 console 日志。
  // 计时从页面第一次出 console 输出（HTML 开始执行）算起：机器忙时 Chrome 光启动就要好几秒，
  // 固定睡眠会把「启动慢」误判成「没加载」（整套测试并行跑时实撞）。
  // 独立 profile：用用户默认 profile 起 headless 会跟正在用的 Chrome 抢锁
  const proc = Bun.spawn([CHROME, "--headless=new", "--disable-gpu", "--no-sandbox", `--user-data-dir=${join(root, tab)}`,
    "--no-first-run", "--no-default-browser-check", "--disable-extensions", "--disable-background-networking", "--disable-component-update",
    "--enable-logging=stderr", "--v=0", `${base}${path}`], { stdout: "ignore", stderr: "pipe" });
  const reader = proc.stderr.getReader(), decoder = new TextDecoder(), began = Date.now();
  let stderr = "", firstConsole = 0;
  try {
    let pending = reader.read();
    for (;;) {
      const now = Date.now();
      if ((firstConsole && now - firstConsole >= settleMs) || /net::ERR_/.test(stderr) || now - began >= maxMs) break;
      const next = await Promise.race([pending, Bun.sleep(250).then(() => null)]);
      if (next === null) continue;
      if (next.done) break;
      stderr += decoder.decode(next.value, { stream: true });
      if (!firstConsole && /:CONSOLE/.test(stderr)) firstConsole = Date.now();
      pending = reader.read();
    }
  } finally {
    await reader.cancel().catch(() => {});
    proc.kill("SIGKILL");
    await proc.exited;
  }
  const errors = consoleFailures(stderr);
  // 页面压根没加载（daemon 挂了/连不上）时 console 一行都不会有——没有报错不等于通过
  if (!firstConsole && !/net::ERR_/.test(stderr)) errors.unshift(`页面 ${maxMs / 1000}s 内没有产生任何 console 输出，疑似没加载起来`);
  for (const m of stderr.matchAll(/net::(ERR_[A-Z_]+)/g)) errors.push(`网络错误 ${m[1]}`);
  return { tab, errors: [...new Set(errors)] };
}

/** 角色工作区（DESIGN §7）：左侧按状态列事项，中间原生聊天，右侧当前角色事项（默认关、可整列关掉）；不设常驻右会话栏。
 *  桌面只挂载外栏，手机只挂载工作区内栏。1040px 时事项栏应停靠，较宽的过程面板应浮起。
 *  右侧事项栏按实际空间：视口 − 轨 − 左栏占列宽 − 300 ≥ 480 才占一列，否则右侧浮层；打开 / 关闭都不改路由，关闭必须释放整列。
 *  path 必须是会话类的一件事（任务 / 线程），PR 页没有过程面板。只使用本机 Google Chrome。 */
export const LAYOUT_WIDTHS = [
  { width: 1440, height: 900 }, { width: 1280, height: 800 }, { width: 1040, height: 768 },
  { width: 1024, height: 768 }, { width: 840, height: 768 }, { width: 390, height: 844 },
] as const;
/** 右栏占列的实际空间规则（与 Workspace.tsx / panes.ts 一致）：视口 − 轨 − 左栏占列宽 − 右栏底限 ≥ 聊天下限。 */
export const RAIL_WIDTH = 64, V4_WIDE_RAIL = 254, MATTERS_WIDTH = 300, DRAWER_FIT_WIDTH = 320, CHAT_MIN_WIDTH = 480;
export function mattersColumnExpected(width: number, leftWidth: number): boolean {
  const rail = width > 640 ? V4_WIDE_RAIL : RAIL_WIDTH;
  return width > 640 && width - rail - leftWidth - MATTERS_WIDTH >= CHAT_MIN_WIDTH;
}
export function drawerColumnExpected(width: number, leftWidth: number): boolean {
  const rail = width > 640 ? V4_WIDE_RAIL : RAIL_WIDTH;
  return width > 640 && width - rail - leftWidth - DRAWER_FIT_WIDTH >= CHAT_MIN_WIDTH;
}
export interface RoleLayoutReading {
  work: boolean; center: boolean; rolesPresent: boolean; sessionsPresent: boolean;
  mattersToggle: boolean; mattersToggleExpanded: boolean | null; mattersPanel: boolean; mattersInLeft: boolean;
  mattersOverlay: boolean; mattersRightOfCenter: boolean; mattersBackdrop: boolean; mattersRows: number; mattersWidth: number;
  leftWidth: number;
  drawer: boolean; overlay: boolean; overlayWithinCenter: boolean; drawerRightOfItem: boolean; drawerBackdrop: boolean;
  drawerSplitHandle: boolean; mattersSplitHandle: boolean; headerHeightDiff: number;
  centerWidth: number; itemWidth: number;
  listOpen: boolean; roles: boolean; rolesToggle: boolean; rolesToggleExpanded: boolean | null;
  sidebarCollapsed: boolean; sidebarOnLeft: boolean; sidebarOverlay: boolean; route: string;
}
/** Browser measurements, with independent checks for missing nodes and real sidebar/chat/matters geometry. */
export function roleLayoutFailures(width: number, got: RoleLayoutReading, opened?: RoleLayoutReading, mattersOpened?: RoleLayoutReading, mattersClosed?: RoleLayoutReading): string[] {
  const errors: string[] = [];
  if (!got?.work) return ["没渲染出角色工作区（.nx-work.nx-role-workspace 不在）"];
  if (!got.center) errors.push("主区没有原生会话（.nx-rw-center .nx-item-wrap）");
  if (!got.rolesPresent) errors.push("当前布局应只挂载一套工作侧栏");
  if (width > 640 && !got.roles) errors.push("桌面工作侧栏不可见");
  // 事项树不许再嵌在左侧；右侧栏默认必须是关的（这一条就是「旧的常驻右栏」的反面）
  if (got.mattersInLeft) errors.push("左侧仍在嵌事项树（应只在右侧栏）");
  if (got.mattersPanel) errors.push("右侧事项栏默认没有关闭");
  if (!got.mattersToggle) errors.push("缺少始终可见的事项入口");
  if (got.mattersToggle && got.mattersToggleExpanded !== false) errors.push("事项入口 aria-expanded 与默认关闭状态不一致");
  if (got.sessionsPresent) errors.push("旧的右侧常驻会话栏仍然存在（.nx-role-sessions）");
  if (got.drawer) errors.push("过程面板默认开着（角色工作区应默认关闭，DESIGN §7）");
  if (width <= 640) {
    const expected = !got.sidebarCollapsed && got.listOpen;
    if (got.roles !== expected) errors.push(expected ? "角色侧栏应展开可见" : "角色侧栏应已收起");
    if (!got.rolesToggle) errors.push("侧栏缺少始终可见的收起与恢复入口");
    if (got.rolesToggleExpanded !== got.roles) errors.push("侧栏按钮 aria-expanded 与真实可见状态不一致");
    if (got.roles && !got.sidebarOverlay) errors.push("窄屏角色侧栏没有作为浮层打开");
  }
  if (opened) {
    const leftWidth = got.roles && got.sidebarOnLeft ? got.leftWidth : 0;
    const drawerDockedExpected = drawerColumnExpected(width, leftWidth);
    if (!opened.drawer) errors.push("手动打开过程面板没有生效");
    else if (drawerDockedExpected) {
      if (opened.overlay) errors.push("宽屏过程面板应作为停靠一列，不应强制浮层");
      if (!opened.drawerRightOfItem) errors.push("宽屏过程面板没有位于聊天主区右侧");
      if (opened.drawerBackdrop) errors.push("宽屏停靠过程面板不应出现遮罩");
      if (opened.itemWidth < CHAT_MIN_WIDTH) errors.push("过程面板占列后聊天窄于 480px（应降级浮层）");
      if (opened.itemWidth > got.itemWidth - 200) errors.push("宽屏打开过程面板没有让出聊天宽度（应停靠占列）");
      if (!opened.drawerSplitHandle) errors.push("过程面板缺少可拖拽分割条");
      if (opened.headerHeightDiff > 2) errors.push(`过程面板顶栏与会话顶栏高度未对齐（差 ${opened.headerHeightDiff}px）`);
    } else {
      if (!opened.overlay || !opened.overlayWithinCenter) errors.push("窄屏过程面板没有作为主区内浮层打开");
      if (Math.abs(opened.itemWidth - got.itemWidth) > 1) errors.push("窄屏过程面板浮层挤占了主区宽度");
    }
    if (!opened.rolesPresent || opened.roles !== got.roles) errors.push("打开过程面板替换或隐藏了左侧角色");
    if (opened.mattersPanel !== got.mattersPanel || opened.mattersInLeft) errors.push("打开过程面板改变了右侧事项栏");
    if (opened.sessionsPresent) errors.push("打开过程面板后出现旧的右侧会话栏");
  }
  if (mattersOpened) {
    if (!mattersOpened.mattersPanel) errors.push("点事项入口没有打开右侧事项栏");
    if (!mattersOpened.mattersToggle || mattersOpened.mattersToggleExpanded !== true) errors.push("事项入口 aria-expanded 与打开状态不一致");
    if (!mattersOpened.rolesPresent || mattersOpened.roles !== got.roles) errors.push("打开右侧事项栏替换或隐藏了左侧角色");
    if (mattersOpened.mattersInLeft) errors.push("左侧仍在嵌事项树（应只在右侧栏）");
    const leftWidth = got.roles && got.sidebarOnLeft ? got.leftWidth : 0;
    const columnExpected = mattersColumnExpected(width, leftWidth);
    if (mattersOpened.mattersPanel) {
      if (columnExpected) {
        if (mattersOpened.mattersOverlay) errors.push("宽屏右侧事项栏应是占位一列，不是浮层");
        if (!mattersOpened.mattersRightOfCenter) errors.push("右侧事项栏没有位于聊天右侧");
        if (mattersOpened.mattersBackdrop) errors.push("宽屏右侧事项栏不应出现遮罩");
        if (mattersOpened.centerWidth > got.centerWidth - 200) errors.push("打开右侧事项栏没有让出聊天宽度（应占一列）");
        if (mattersOpened.centerWidth < CHAT_MIN_WIDTH) errors.push("右侧事项栏占列后聊天窄于 480px（应改为浮层）");
      } else {
        if (!mattersOpened.mattersOverlay) errors.push("空间不够时右侧事项栏没有作为右侧浮层打开");
        if (!mattersOpened.mattersBackdrop) errors.push("窄屏右侧事项栏缺少遮罩");
        if (Math.abs(mattersOpened.centerWidth - got.centerWidth) > 1) errors.push("窄屏右侧事项栏浮层挤占了聊天宽度");
      }
      if (mattersOpened.route !== got.route) errors.push("打开右侧事项栏改变了当前任务地址");
    }
  }
  if (mattersClosed) {
    if (mattersClosed.mattersPanel) errors.push("右侧事项栏无法关闭");
    if (mattersClosed.mattersToggleExpanded !== false) errors.push("关闭后事项入口 aria-expanded 仍为打开");
    if (Math.abs(mattersClosed.centerWidth - got.centerWidth) > 1) errors.push("关闭右侧事项栏没有释放整列宽度");
    if (mattersClosed.route !== got.route) errors.push("关闭右侧事项栏改变了当前任务地址");
    if (!mattersClosed.center) errors.push("关闭右侧事项栏后聊天消失");
  }
  return [...new Set(errors)];
}
export function sidebarLayoutFailures(width: number, states: { before: RoleLayoutReading; expanded: RoleLayoutReading; collapsed: RoleLayoutReading; reloaded: RoleLayoutReading; restored: RoleLayoutReading }): string[] {
  const { before, expanded, collapsed, reloaded, restored } = states, errors: string[] = [];
  if (!expanded.roles || !expanded.rolesPresent) errors.push("侧栏入口无法展开角色");
  if (collapsed.roles || !collapsed.sidebarCollapsed) errors.push("侧栏入口无法收起角色");
  if (reloaded.roles || !reloaded.sidebarCollapsed) errors.push(width >= 1100 ? "刷新后没有保留侧栏收起状态" : "窄屏刷新后角色浮层没有默认关闭");
  if (!restored.roles || restored.sidebarCollapsed) errors.push("侧栏收起后无法恢复角色");
  for (const state of [expanded, collapsed, reloaded, restored]) {
    if (!state.rolesPresent) errors.push("收起与恢复侧栏时移除了角色容器");
    if (state.mattersPanel) errors.push("收起与恢复侧栏时右侧事项栏不该自己打开");
    if (!state.rolesToggle) errors.push("侧栏收起或展开后缺少恢复与收起入口");
    if (state.rolesToggleExpanded !== state.roles) errors.push("侧栏切换后 aria-expanded 与真实可见状态不一致");
    if (state.route !== before.route) errors.push("侧栏收起或恢复改变了当前会话路由");
    if (state.sessionsPresent) errors.push("侧栏切换后出现旧的右侧会话栏");
    if (!state.center) errors.push("侧栏切换后聊天消失");
  }
  if (width >= 1100) {
    if (!expanded.sidebarOnLeft || !restored.sidebarOnLeft) errors.push("展开后的角色没有位于聊天左侧");
    if (collapsed.centerWidth <= expanded.centerWidth + 1) errors.push("桌面收起侧栏没有释放聊天宽度");
  } else {
    if (!expanded.listOpen || !restored.listOpen || !expanded.sidebarOverlay || !restored.sidebarOverlay) errors.push("窄屏侧栏没有通过角色浮层展开");
    if (Math.abs(expanded.centerWidth - collapsed.centerWidth) > 1 || Math.abs(restored.centerWidth - collapsed.centerWidth) > 1) errors.push("窄屏打开侧栏浮层挤占了聊天宽度");
  }
  if (Math.abs(expanded.centerWidth - restored.centerWidth) > 1) errors.push("恢复侧栏后聊天宽度没有还原");
  return [...new Set(errors)];
}
export async function layoutChecks(base: string, path: string, settleMs = 7_000): Promise<{ width: number; errors: string[] }[]> {
  const cdp = await launchCdp();
  const out: { width: number; errors: string[] }[] = [];
  // Visibility includes ancestor opacity, CSS visibility and viewport intersection. Hit testing below
  // ensures the native Chrome click is not silently dispatched through a covering overlay.
  const visible = `(el) => { if (!el || !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false; const r=el.getBoundingClientRect(); return r.width>0 && r.height>0 && r.right>0 && r.bottom>0 && r.left<innerWidth && r.top<innerHeight; }`;
  const roleControls = ".nx-rw-sidebar-toggle";
  const clickVisible = async (selector: string) => {
    const point = await cdp.ev<{ x: number; y: number } | null>(`(() => {
      const shown = ${visible};
      for (const button of document.querySelectorAll(${JSON.stringify(selector)})) {
        if (!shown(button)) continue;
        const r=button.getBoundingClientRect(), x=Math.max(0,r.left)+Math.min(r.width,innerWidth-Math.max(0,r.left))/2, y=Math.max(0,r.top)+Math.min(r.height,innerHeight-Math.max(0,r.top))/2;
        const hit=document.elementFromPoint(x,y); if (hit && button.contains(hit)) return {x,y};
      }
      return null;
    })()`);
    if (!point) return false;
    await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", ...point, button: "left", clickCount: 1 });
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...point, button: "left", clickCount: 1 });
    return true;
  };
  /** 有界等待某个元素真的挂进 DOM（菜单是点出来的，不能直接改 signal / URL 代替这次点击）。 */
  const waitFor = async (selector: string, timeoutMs = 2_000) => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (await cdp.ev<boolean>(`!!document.querySelector(${JSON.stringify(selector)})`)) return true;
      if (Date.now() >= deadline) return false;
      await Bun.sleep(50);
    }
  };
  /** 真实路径：点单行顶栏右侧「过程与改动」按钮。 */
  const openProcessFromMenu = async () => {
    return await clickVisible(".nx-rw-center .nx-head-tools [data-act='toggle-drawer']");
  };
  try {
    for (const w of LAYOUT_WIDTHS) {
      await cdp.open(`${base}${path}`, { width: w.width, height: w.height, waitMs: settleMs });
      const read = () => cdp.ev<RoleLayoutReading>(`(() => {
        const work = document.querySelector(".nx-work.nx-role-workspace"), find = (s) => work && work.querySelector(s), shown = ${visible};
        const center = find(".nx-rw-center"), itemEl = find(".nx-rw-center .nx-item"), drawer = find(".nx-rw-center .nx-drawer"), drawerBackdrop = find(".nx-rw-center .nx-rw-drawer-backdrop"), matters=find(".nx-rw-aside"), mattersToggle=find(".nx-rw-matters-toggle"), mattersBackdrop=find(".nx-rw-matters-backdrop");
        const phone = ${w.width <= 640};
        const roles = phone ? find("#nx-role-sidebar[data-work-sidebar]") : document.querySelector(".nx-rail.nx-sidebar [data-work-sidebar]");
        const rolesPresent = !!roles && document.querySelectorAll("[data-work-sidebar]").length === 1;
        const c=center&&center.getBoundingClientRect(), it=itemEl&&itemEl.getBoundingClientRect(), d=drawer&&drawer.getBoundingClientRect(), r=roles&&roles.getBoundingClientRect(), m=matters&&matters.getBoundingClientRect();
        const headBar = find(".nx-rw-center .nx-head-bar"), panelTabs = drawer?.querySelector(".nx-panel-tabs");
        const headH = headBar ? headBar.getBoundingClientRect().height : 0, tabsH = panelTabs ? panelTabs.getBoundingClientRect().height : 0;
        const toggle=[...document.querySelectorAll(${JSON.stringify(roleControls)})].find(shown), expanded=toggle&&toggle.getAttribute('aria-expanded');
        const matterExpanded=mattersToggle&&mattersToggle.getAttribute('aria-expanded');
        return { work: !!work, center: shown(find(".nx-rw-center .nx-item-wrap")), rolesPresent, sessionsPresent: !!find(".nx-role-sessions"),
          mattersToggle: !!mattersToggle && shown(mattersToggle), mattersToggleExpanded: matterExpanded==='true'?true:matterExpanded==='false'?false:null,
          mattersPanel: !!matters && shown(matters), mattersInLeft: !!roles?.querySelector(".nx-rw-matters, .nx-rw-aside"),
          mattersOverlay: !!matters && ['absolute','fixed'].includes(getComputedStyle(matters).position),
          mattersRightOfCenter: !!c && !!m && m.width>0 && m.left >= c.right - 1,
          mattersBackdrop: !!mattersBackdrop && shown(mattersBackdrop),
          mattersRows: matters ? matters.querySelectorAll('.nx-rw-session').length : 0,
          // 桌面外栏宽度已计入 V4_WIDE_RAIL，不能再从主区宽度扣一次。
          mattersWidth: m && m.width>0 ? m.width : 0, leftWidth: phone && r && r.width>0 ? r.width : 0,
          drawer: shown(drawer), overlay: !!drawer && drawer.getAttribute("data-overlay") === "true",
          drawerRightOfItem: !!it && !!d && d.width>0 && d.left >= it.right - 1,
          drawerBackdrop: !!drawerBackdrop && shown(drawerBackdrop),
          drawerSplitHandle: shown(find('.nx-rw-center .nx-split-handle[data-split-pane="drawer"]')),
          mattersSplitHandle: shown(find('.nx-split-handle[data-split-pane="matters"]')),
          headerHeightDiff: headH && tabsH ? Math.round(Math.abs(headH - tabsH)) : 0,
          centerWidth: c ? c.width : 0, itemWidth: it ? it.width : 0,
          overlayWithinCenter: !!c && !!d && d.left >= c.left - 1 && d.right <= c.right + 1,
          listOpen: !!work && work.getAttribute("data-list-open") === "true", roles: shown(roles), rolesToggle: !!toggle,
          rolesToggleExpanded: expanded==='true'?true:expanded==='false'?false:null,
          sidebarCollapsed: !!find('.nx-role-layout[data-sidebar-collapsed="true"]'),
          sidebarOnLeft: !!r && !!c && r.width>0 && r.right<=c.left+1,
          sidebarOverlay: !!roles && ['absolute','fixed'].includes(getComputedStyle(roles).position),
          route: location.pathname+location.search+location.hash };
      })()`);
      const until = async (ready: (s: RoleLayoutReading) => boolean) => {
        const deadline = Date.now() + 2_000; let state = await read();
        while (!ready(state) && Date.now() < deadline) { await Bun.sleep(50); state = await read(); }
        return state;
      };
      let got = await read();
      const clicked = await openProcessFromMenu();
      // 浮层从右侧滑入，刚可见时仍可能越过主区右边缘。等它进入主区再断言几何位置。
      const opened = clicked ? await until((s) => s.drawer && (!s.overlay || s.overlayWithinCenter)) : await read();
      const errors = [...cdp.takeExceptions().map((e) => `Uncaught ${e}`), ...roleLayoutFailures(w.width, got, opened)];
      if (!clicked) errors.push("没有找到会话的「过程与改动」菜单入口");
      if (opened.drawer) {
        if (!await clickVisible(".nx-rw-center .nx-panel-close")) errors.push("过程面板打开后缺少可点击的关闭入口");
        await until((s) => !s.drawer);
      }
      // closeDrawer() writes drawer=off into the URL (state/drawer.ts). Matters must compare against the
      // post-process baseline, otherwise every viewport falsely reports that opening/closing matters changed the task address.
      const mattersBefore = await read();
      // 右侧事项栏：默认关 → 点入口打开（宽屏一列 / 窄屏浮层）→ 关掉后宽度回到原样。
      // 浮层打开时入口被面板盖住，用栏内关闭按钮；宽屏一列时直接再点入口。
      const mattersClicked = await clickVisible(".nx-rw-matters-toggle");
      if (!mattersClicked) errors.push("没有找到可点击的事项入口");
      const mattersOpened = mattersClicked ? await until((s) => s.mattersPanel) : await read();
      const mattersClosedClicked = mattersOpened.mattersPanel
        ? await clickVisible(mattersOpened.mattersOverlay ? ".nx-rw-aside-close" : ".nx-rw-matters-toggle")
        : false;
      if (mattersOpened.mattersPanel && !mattersClosedClicked) errors.push("右侧事项栏打开后没有可点击的关闭入口");
      const mattersClosed = mattersClosedClicked ? await until((s) => !s.mattersPanel) : await read();
      errors.push(...roleLayoutFailures(w.width, mattersBefore, undefined, mattersOpened, mattersClosed));
      if (w.width <= 640) {
        const before = await read();
        if (!before.roles) await clickVisible(roleControls);
        const expanded = await until((s) => s.roles && !s.sidebarCollapsed);
        const collapsedClicked = await clickVisible(roleControls);
        if (!collapsedClicked) errors.push("展开侧栏后收起按钮不可点击");
        const collapsed = collapsedClicked ? await until((s) => !s.roles && s.sidebarCollapsed) : await read();
        await cdp.open(`${base}${before.route}`, { width: w.width, height: w.height, waitMs: settleMs });
        const reloaded = await read();
        if (!await clickVisible(roleControls)) errors.push("收起侧栏后恢复按钮不可点击");
        const restored = await until((s) => s.roles && !s.sidebarCollapsed);
        errors.push(...sidebarLayoutFailures(w.width, { before, expanded, collapsed, reloaded, restored }));
        const phoneSb = await cdp.ev<{ legacyLink: boolean; searchBtn: boolean; tabs: boolean; selected: string | null }>(`(() => {
          const box = document.querySelector('#nx-role-sidebar[data-work-sidebar]');
          return {
            legacyLink: !!document.querySelector('[data-act="work-library"]'),
            searchBtn: !!box?.querySelector('[data-act="open-search"]'),
            tabs: box?.querySelectorAll('.nx-rw-sidebar-tabs [role="tab"]').length === 2,
            selected: box?.querySelector('.nx-row[aria-current="true"]')?.dataset.id ?? null,
          };
        })()`);
        if (phoneSb.legacyLink || !phoneSb.searchBtn) errors.push("手机侧栏未移除旧 work-library 入口或缺少全局搜索按钮");
        if (!phoneSb.tabs) errors.push("手机侧栏缺少事项/旁观页签");
        if (phoneSb.selected !== new URL(before.route, base).searchParams.get("item")) errors.push("手机侧栏没有高亮当前选中项");
        if (restored.roles) { await clickVisible(roleControls); await until((s) => !s.roles); }
      } else {
        const baseline = await read();
        const wideSb = await cdp.ev<{
          railMode: string | null;
          railWidth: number;
          legacyLink: boolean;
          deskText: string;
          deskH: number;
          hasDeskSub: boolean;
          hasViewTrigger: boolean;
          filterBarH: number;
          filterOverflow: boolean;
          hasOrphanReadAll: boolean;
          selected: string | null;
        }>(`(() => {
          const shell = document.querySelector('.nx-shell');
          const rail = document.querySelector('.nx-rail.nx-sidebar');
          const box = rail?.querySelector('[data-work-sidebar]');
          const desk = rail?.querySelector('.nx-start-chat');
          const filterBar = box?.querySelector('.nx-sb-filter-bar');
          return {
            railMode: shell?.getAttribute('data-rail') ?? null,
            railWidth: rail ? Math.round(rail.getBoundingClientRect().width) : 0,
            legacyLink: !!document.querySelector('[data-act="work-library"]'),
            deskText: (desk?.textContent || '').trim(),
            deskH: desk ? Math.round(desk.getBoundingClientRect().height) : 0,
            hasDeskSub: !!rail?.querySelector('.nx-desk-entry-sub'),
            hasViewTrigger: !!box?.querySelector('.nx-sb-view-trigger[data-act="sb-view-menu"]'),
            filterBarH: filterBar ? Math.round(filterBar.getBoundingClientRect().height) : 0,
            filterOverflow: filterBar ? filterBar.scrollWidth > filterBar.clientWidth + 1 : false,
            hasOrphanReadAll: !!box?.querySelector('.nx-sb-readall-top'),
            selected: box?.querySelector('.nx-sb-matter[aria-current="true"]')?.getAttribute('data-id') ?? null,
          };
        })()`);
        if (wideSb.railMode !== "wide" || wideSb.railWidth !== 248) errors.push(`桌面工作区未保持 248px 稳定宽侧栏（mode=${wideSb.railMode}, width=${wideSb.railWidth}）`);
        if (wideSb.legacyLink) errors.push("侧栏仍残留旧 work-library 跳页入口");
        const hasMainName = wideSb.deskText.includes("新建会话") || /New (session|chat)/i.test(wideSb.deskText);
        if (!hasMainName || wideSb.deskText.includes("案头") || /\bDesk\b/.test(wideSb.deskText) || wideSb.hasDeskSub || wideSb.deskH <= 0 || wideSb.deskH > 40) {
          errors.push(`新建会话单行入口不符合规范（text=${wideSb.deskText}, h=${wideSb.deskH}, sub=${wideSb.hasDeskSub}）`);
        }
        if (!wideSb.hasViewTrigger) errors.push("侧栏缺少统一的分组/范围下拉触发器");
        if (wideSb.hasOrphanReadAll || wideSb.filterOverflow || wideSb.filterBarH > 30) {
          errors.push(`侧栏关注筛选条出现换行或溢出（h=${wideSb.filterBarH}, overflow=${wideSb.filterOverflow}）`);
        }
        if (wideSb.selected !== new URL(baseline.route, base).searchParams.get("item")) errors.push("宽侧栏未保底高亮当前会话事项");
        const menuSteps: Array<{ opt: string; expectAttr: string; label: string }> = [
          { opt: '[data-group-opt="project"]', expectAttr: '[data-view-mode="project"][data-scope="all"]', label: "按项目" },
          { opt: '[data-scope-opt="observe"]', expectAttr: '[data-scope="observe"]', label: "外部旁观" },
          { opt: '[data-group-opt="status"]', expectAttr: '[data-view-mode="status"][data-scope="all"]', label: "默认分组" },
        ];
        for (const step of menuSteps) {
          if (!await clickVisible('.nx-rail.nx-sidebar .nx-sb-view-trigger[data-act="sb-view-menu"]')) {
            errors.push(`宽侧栏无法展开分组/范围菜单（${step.label}）`);
            continue;
          }
          await waitFor(".nx-rail.nx-sidebar .nx-sb-view-menu");
          if (!await clickVisible(`.nx-rail.nx-sidebar .nx-sb-view-menu ${step.opt}`)) {
            errors.push(`宽侧栏菜单缺少「${step.label}」选项`);
            continue;
          }
          await waitFor(`.nx-rail.nx-sidebar .nx-sb-view-trigger${step.expectAttr}`);
          const afterSwitch = await read();
          const railAfter = await cdp.ev<{ railMode: string | null; railWidth: number }>(`(() => {
            const shell = document.querySelector('.nx-shell'), rail = document.querySelector('.nx-rail.nx-sidebar');
            return { railMode: shell?.getAttribute('data-rail') ?? null, railWidth: rail ? Math.round(rail.getBoundingClientRect().width) : 0 };
          })()`);
          if (afterSwitch.route !== baseline.route || Math.abs(afterSwitch.centerWidth - baseline.centerWidth) > 1 || railAfter.railMode !== "wide" || railAfter.railWidth !== 248) {
            errors.push(`切换「${step.label}」改变了当前会话路由或导致侧栏/主区宽度跳动`);
          }
        }
      }
      errors.push(...cdp.takeExceptions().map((e) => `Uncaught ${e}`));
      out.push({ width: w.width, errors: [...new Set(errors)] });
    }
  } finally { await cdp.close(); }
  return out;
}

/** 验证真实导航入口、旧日历改写与计数。在没有角色数据的预发布环境也能执行。 */
export async function navigationChecks(base: string): Promise<{ width: number; errors: string[] }[]> {
  const cdp = await launchCdp(), results: { width: number; errors: string[] }[] = [];
  const exists = (selector: string) => `!![...document.querySelectorAll(${JSON.stringify(selector)})].find(el => el.getClientRects().length)`;
  const click = (selector: string) => cdp.ev<boolean>(`(() => {
    const button = [...document.querySelectorAll(${JSON.stringify(selector)})].find(el => el.getClientRects().length);
    if (!button) return false;
    button.click(); return true;
  })()`);
  const ready = async (expr: string, timeoutMs = 6_000) => {
    const end = Date.now() + timeoutMs;
    do { if (await cdp.ev<boolean>(expr)) return true; await Bun.sleep(50); } while (Date.now() < end);
    return false;
  };
  const openNewPicker = async (phone: boolean) => {
    const end = Date.now() + 6_000;
    let nextTryAt = 0;
    while (Date.now() < end) {
      if (await cdp.ev<boolean>(exists(".nx-picker .nx-contact-s"))) return true;
      if (Date.now() >= nextTryAt && !await cdp.ev<boolean>(exists(".nx-picker"))) {
        if (phone) {
          await click('.nx-draft [data-act="choose-role"]');
        } else {
          await click(".nx-new-btn");
        }
        nextTryAt = Date.now() + 350;
      }
      await Bun.sleep(50);
    }
    return await cdp.ev<boolean>(exists(".nx-picker .nx-contact-s"));
  };
  try {
    for (const size of LAYOUT_WIDTHS) {
      const errors: string[] = [];
      const phone = size.width <= 640;
      await cdp.open(`${base}/?tab=work&item=work-library`, { ...size, waitMs: 120 });
      if (!await ready(`new URLSearchParams(location.search).get('tab') === 'work' && new URLSearchParams(location.search).get('item') === 'assistant' && !document.querySelector('[data-act="work-library"]') && !!document.querySelector('.nx-shell') && ${phone ? exists(".nx-bar") : "document.querySelector('.nx-shell')?.getAttribute('data-rail') === 'wide'"}`)) {
        errors.push("旧 work-library 书签未规范化回新建会话或未保持宽侧栏");
      }
      if (!await ready(exists(".nx-as-new textarea")) || await cdp.ev(exists(".nx-bento-grid"))) errors.push("新建页没有直接显示独立输入框");
      if (!phone && !await ready(exists(".nx-sidebar .nx-start-chat"))) errors.push("缺少新建会话入口");
      // 手机端用输入框上方的选角色按钮，桌面同时验证独立的指定角色入口。
      if (!await openNewPicker(phone)) errors.push("新建联系人选择器未打开");
      else {
        const centered = await cdp.ev<boolean>(`(() => {
          const panel = document.querySelector('.nx-picker');
          panel.querySelector('.nx-contact-s').textContent = '较长的角色说明'.repeat(60);
          const rect = panel.getBoundingClientRect();
          return rect.left >= 0 && rect.right <= innerWidth && Math.abs(rect.left + rect.width / 2 - innerWidth / 2) <= 1;
        })()`);
        if (!centered) errors.push("长角色说明让新建弹窗偏离视口中心");
        await click('.nx-contact[data-key="assistant"]');
      }
      // Composer restores the draft's text and attachments on mount, then sets the textarea height.
      if (!await ready("document.querySelector('.nx-draft textarea')?.style.height")) errors.push("没有打开主助手新会话草稿");
      else {
        const modelError = await draftModelCheck(cdp);
        if (modelError) errors.push(modelError);
        const { root } = await cdp.send("DOM.getDocument");
        const { nodeId } = await cdp.send("DOM.querySelector", { nodeId: root.nodeId, selector: ".nx-draft input[type=file]" });
        await cdp.send("DOM.setFileInputFiles", { nodeId, files: [join(import.meta.dir, "../web/public/achai.png")] });
        if (!await ready(exists(".nx-draft .nx-thumb"))) errors.push("新会话没有显示附图");
        else {
          await cdp.ev("document.querySelector('.nx-draft textarea').focus()");
          for (const type of ["keyDown", "keyUp"]) {
            await cdp.send("Input.dispatchKeyEvent", { type, key: "ArrowLeft", code: "ArrowLeft", windowsVirtualKeyCode: 37 });
          }
          const clear = await cdp.ev<boolean>(`(() => {
            const box = document.querySelector('.nx-draft'), input = box.querySelector('textarea');
            const style = getComputedStyle(input);
            const ring = style.outlineStyle === 'none' ? 0 : Math.max(0, parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset));
            const gap = input.getBoundingClientRect().top - box.querySelector('.nx-thumb').getBoundingClientRect().bottom;
            return input.matches(':focus-visible') && gap - ring >= 4;
          })()`);
          if (!clear) errors.push("附图和输入框聚焦描边之间缺少间距");
          await click(".nx-draft .nx-thumb button");
        }
      }
      await cdp.open(`${base}/?tab=calendar&date=2026-11-18&calendarView=month`, { ...size, waitMs: 120 });
      if (!await ready(`${exists('.nx-cal-grid.month')} && new URLSearchParams(location.search).get('tab') === 'today' && new URLSearchParams(location.search).get('todayView') === 'calendar' && new URLSearchParams(location.search).get('date') === '2026-11-18'`)) errors.push("旧日历书签未保留月视图和日期");
      if (!await click('.nx-td-view [data-view="todos"]') || !await ready(exists('.nx-td-layout'))) errors.push("今日未切到待办");
      if (!await click('.nx-td-view [data-view="board"]') || !await ready(exists('#nx-td-board'))) errors.push("今日未切到会话看板");
      if (phone && await cdp.ev(exists(".nx-fab"))) errors.push("会话看板仍有浮钮遮挡会话");
      if (!await click('.nx-dq button[aria-expanded="false"]') || !await ready(exists(".nx-dq-form textarea"))) {
        errors.push("派发队列未加载或无法展开");
      } else {
        const inside = await cdp.ev<boolean>(`[...document.querySelectorAll('.nx-dq :is(button, input, select, textarea)')].every(el => {
          const rect = el.getBoundingClientRect();
          return !rect.width || (rect.left >= -1 && rect.right <= innerWidth + 1);
        })`);
        if (!inside) errors.push("派发队列有按钮或输入框超出屏幕");
        if (!await click('.nx-dq button[aria-expanded="true"]') || !await ready("!document.querySelector('.nx-dq-form')")) errors.push("派发队列无法收起");
      }
      if (!await click('.nx-board-tools > button[aria-expanded="false"]') || !await ready(exists(".nx-compare textarea"))) {
        errors.push("双方案未加载或无法展开");
      } else {
        const fits = await cdp.ev<boolean>(`[...document.querySelectorAll('.nx-compare :is(button, input, select, textarea)')].every(el => {
          const box = el.getBoundingClientRect();
          return !box.width || (box.left >= -1 && box.right <= innerWidth + 1);
        })`);
        if (!fits) errors.push("双方案控件超出屏幕");
        if (!await click('.nx-board-tools > button[aria-expanded="true"]') || !await ready("!!document.querySelector('.nx-compare[hidden]') && !" + exists(".nx-compare textarea"))) errors.push("双方案无法收起");
      }
      if (!await click('.nx-td-view [data-view="calendar"]') || !await ready(exists('.nx-cal-grid.week'))) errors.push("今日未切到默认周视图");
      if (phone) {
        if (!await ready(`JSON.stringify([...document.querySelectorAll('.nx-bar .nx-bar-item')].filter(el => el.getClientRects().length).map(el => el.dataset.navKey)) === '["work","today","chat"]'`)) errors.push("手机底栏不是会话、今日、新会话三项");
        if (!await ready(exists('.nx-m-more .nx-more-btn')) || !await click('.nx-m-more .nx-more-btn') || !await ready(exists('.nx-m-more [data-key="roles"]')) || !await click('.nx-m-more [data-key="roles"]')) errors.push("手机更多菜单缺少角色入口");
      } else if (!await ready(exists('.nx-rail [aria-keyshortcuts="3"][data-nav-key="roles"]')) || !await click('.nx-rail [aria-keyshortcuts="3"][data-nav-key="roles"]')) errors.push("桌面轨第三项不是角色");
      if (!await ready(exists('.nx-roles-directory input[type="search"]'))) errors.push("角色导航未打开独立角色目录");
      if (await cdp.ev(`${exists('[data-work-sidebar]')} || ${exists('.nx-cal-grid')}`)) errors.push("角色页渲染了工作侧栏或日历");
      errors.push(...cdp.takeExceptions().map((e) => `Uncaught ${e}`));
      results.push({ width: size.width, errors });
    }
  } finally { await cdp.close(); }
  return results;
}

/** 布局检查用的那件事：必须是会话类（任务 / 线程），面板只对它们开；看板上没有就不测（照实说跳过，不拿 PR 页空过） */
export async function smokeSessionItem(base: string): Promise<string | null> {
  const r = await fetch(`${base}/api/work/items`).then((x) => x.json()).catch(() => null) as { items?: { id: string; kind: string }[] } | null;
  const it = (r?.items || []).find((x) => x.kind === "task" || x.kind === "thread");
  return it ? `/?tab=work&item=${encodeURIComponent(it.id)}` : null;
}

if (import.meta.main) {
  const base = (process.argv[2] || "http://127.0.0.1:4519").replace(/\/+$/, "");
  const probe = await fetch(`${base}/api/state`, { signal: AbortSignal.timeout(3_000) }).catch(() => null);
  if (!probe || !probe.ok) {
    console.error(`❌ 无法连接被测服务 ${base}/api/state（status=${probe?.status ?? "unreachable"}）。请先运行 own stage --ref <分支> 拉起 :4519 预发布服务并完成 bun run build:web。`);
    process.exit(1);
  }
  const root = mkdtempSync(join(tmpdir(), "ownward-stage-smoke-"));
  let failed = 0;
  try {
    const { smokeOnboarding } = await import("./onboarding-smoke.ts");
    await smokeOnboarding();
    const itemPage = await smokeItemPage(base);
    if (!itemPage) console.log("   ⚠️ 看板上没有任何一件事，跳过一件事页");
    const approvalPage = await smokeApprovalPage(base);
    if (!approvalPage) console.log(`   ⚠️ 被测 daemon 上没有预置审批 ${APPROVAL_ITEM}，跳过带审批卡的对话页`);
    for (const page of [...SMOKE_PAGES, ...(itemPage ? [itemPage] : []), ...(approvalPage ? [approvalPage] : [])]) {
      const r = await loadPage(base, page.path, page.label, root);
      if (r.errors.length) { failed++; console.log(`   ❌ ${page.path}`); for (const e of r.errors.slice(0, 5)) console.log(`      ${e}`); }
      else console.log(`   ✅ ${page.path}`);
    }
    for (const { width, errors } of await navigationChecks(base)) {
      if (errors.length) { failed++; console.log(`   失败 · 导航 @${width} · ${errors.join("；")}`); }
      else console.log(`   通过 · 导航 @${width}（角色、今日总览、会话看板、旧日历）`);
    }
    // 角色布局桌面 / 平板 / 手机档：拿一件真实会话类的事，验证默认关闭和手动浮层。
    const layoutPath = await smokeSessionItem(base);
    if (!layoutPath) console.log("   ⚠️ 看板上没有任务 / 线程，跳过布局档（面板只对会话类开，拿 PR 页测会空过）");
    else for (const r of await layoutChecks(base, layoutPath)) {
      if (r.errors.length) { failed++; console.log(`   ❌ ${layoutPath} @${r.width}`); for (const e of r.errors.slice(0, 5)) console.log(`      ${e}`); }
      else console.log(`   ✅ ${layoutPath} @${r.width}（过程默认关且可浮层打开、工作侧栏可收起恢复、右侧事项默认关可整列开合、无旧右侧会话栏）`);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
  process.exit(failed ? 1 : 0);
}

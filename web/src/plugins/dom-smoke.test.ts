// 插件中心与声明式自定义功能视图 DOM 冒烟测试：
// 覆盖左侧目录导航、「已安装（飞书/GitHub/Gmail/股票 + IBKR/长桥 + 本地插件）」、类型/搜索筛选、侧滑检查器抽屉、
// 切到声明式「资产总览」渲染净值与持仓、以及一键固定到左侧导航栏。
import { afterAll, beforeAll, expect, test } from "bun:test";
import { Window } from "happy-dom";

const win = new Window({ url: "http://127.0.0.1:4517/?tab=plugins" });
const g = globalThis as any;
const KEYS = [
  "window", "document", "navigator", "location", "history", "localStorage", "sessionStorage",
  "HTMLElement", "HTMLTextAreaElement", "HTMLInputElement", "HTMLSelectElement", "HTMLDialogElement",
  "Element", "Node", "Text", "Event", "KeyboardEvent", "MouseEvent", "CustomEvent",
  "matchMedia", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame",
  "addEventListener", "removeEventListener", "dispatchEvent", "DocumentFragment", "SVGElement",
];
const saved: Record<string, unknown> = {};
let h: any, render: any, act: any;
const fetchedUrls: string[] = [];
let portfolioPinned = false;

const INSIGHTS_FIXTURE = (days: number) => ({
  ok: true,
  days,
  from: days === 30 ? "2026-11-06" : "2026-11-29",
  to: "2026-12-05",
  updatedAt: "2026-12-05T08:00:00Z",
  totals: {
    activeRoles: 4,
    activeRolesSub: "在岗 6 · 休眠 2",
    totalTasks: days === 30 ? 48 : 12,
    totalTasksSub: "均 2.1 轮/任务",
    singleTurnRatePct: 75,
    singleTurnSub: "单轮 9 / 多轮 3",
    approvalAutoRatePct: 82.5,
    approvalSub: "人工 P50 12s · P90 45s",
    orchestratorCalls: 26,
    orchestratorSub: "派发 12 · 续推 6 · 问询 3",
    compactionsCount: 2,
    compactionsSub: "自动 1 / 手动 1 · 峰值 240k",
    shiftSuccessRatePct: 95,
    shiftSub: "成功 19 / 失败 1 · 启用 3",
    worktreeReclaimableKb: 524_288,
    worktreeSub: "5 个目录 · 2 个可清理（总 1.2 GB）",
  },
  dailyActivity: [
    { day: "2026-12-04", tasks: 5, turns: 11, singleTurn: 4, multiTurn: 1, compactions: 1, tooltipSub: "11 轮 · 1 次压缩" },
    { day: "2026-12-05", tasks: 7, turns: 14, singleTurn: 5, multiTurn: 2, compactions: 1, tooltipSub: "14 轮 · 1 次压缩" },
  ],
  roleHealth: {
    totalActiveRoles: 6,
    dormantCount: 2,
    roles: [
      { roleId: "owner-core", roleName: "Core Owner", roleKind: "project", roleKindLabel: "项目 Owner", status: "active", tasks: 8, turns: 16, avgTurnsPerTask: 2.0, avgDurationMs: 4200, singleTurnRatePct: 75, followUpTasks: 2, compactions: 2, lastActiveAt: "2026-12-05T07:00:00Z", dormantDays: 0, route: "?tab=work&item=role%3Aowner-core" },
      { roleId: "owner-sleep", roleName: "休眠专家", roleKind: "domain", roleKindLabel: "领域角色", status: "dormant", tasks: 0, turns: 0, avgTurnsPerTask: 0, avgDurationMs: 0, singleTurnRatePct: 0, followUpTasks: 0, compactions: 0, lastActiveAt: null, dormantDays: null, route: "?tab=work&item=role%3Aowner-sleep" },
    ],
  },
  friction: {
    approvalHotspots: [
      { key: "bash:Bash:git push", label: "Bash · git push", kind: "bash", kindLabel: "命令执行", risky: true, total: 4, autoCount: 1, humanCount: 3, denyCount: 1, expiredCount: 0, autoRatePct: 25, waitP50Ms: 12000, waitP90Ms: 45000 },
    ],
    contextHotspots: [
      { taskId: "20261205-hot1", headline: "重构调度与看板统计", roleName: "Core Owner", provider: "Antigravity (AGY)", userFollowUps: 3, turns: 9, compactions: 2, peakContextTokens: 240000, contextWindow: 1000000, peakUsagePct: 24, hasCompact: true, highFollowUp: true, lastAt: "2026-12-05T07:30:00Z", route: "?tab=work&item=20261205-hot1" },
    ],
  },
  orchestration: {
    actions: [
      { key: "dispatch_task", label: "新开任务 (dispatch_task)", value: 12, sharePct: 46.2 },
      { key: "follow_task", label: "续推已有任务 (follow_task)", value: 6, sharePct: 23.1 },
    ],
    approvalVia: [
      { key: "policy", label: "策略自动放行", value: 16, sharePct: 80 },
      { key: "web", label: "工作台人工处理", value: 4, sharePct: 20 },
    ],
    mcpTools: [
      { key: "list_roles:org-main", tool: "list_roles", callerKind: "org-main", calls: 9, errors: 0, errorRatePct: 0, avgDurationMs: 14 },
    ],
  },
  delivery: {
    engines: [
      { providerId: "claude", label: "Claude Code", turns: 18, turnSharePct: 72, sessions: 5, avgDurationMs: 3800, completedRuns: 17, failedRuns: 1, interruptedRuns: 0, successRatePct: 94.4 },
    ],
    shifts: {
      jobs: [
        { jobId: "shf-1", name: "每日巡检", roleName: "Core Owner", enabled: true, scheduleText: "0 9 * * *", status: "healthy", runs: 7, okRuns: 7, errorRuns: 0, skippedRuns: 0, successRatePct: 100, consecutiveErrors: 0, hasErrors: false, lastRunAt: "2026-12-05T01:00:00Z" },
      ],
    },
    worktrees: {
      summary: { totalCount: 5, totalKb: 1200000, reclaimableCount: 2, reclaimableKb: 524288, scannedAt: "2026-12-05T07:55:00Z", stale: false },
      entries: [
        { name: "ownward-clean-1", projectName: "ownward", branch: "ownward/clean-1", state: "clean", sizeKb: 524288, dirty: 0, unmergedCommits: 0, removable: true, pinned: false, taskCount: 1, lastActiveAt: "2026-12-04T12:00:00Z" },
      ],
    },
  },
});

const VIEWS_FIXTURE = () => ({
  ok: true,
  pinned: portfolioPinned ? [{ id: "portfolio", name: "资产总览", shortName: "资产", icon: "wallet" }] : [],
  views: [
    {
      id: "portfolio",
      name: "资产总览",
      shortName: "资产",
      description: "双账户净值与持仓汇总",
      icon: "wallet",
      kind: "declarative",
      origin: "seed",
      enabled: true,
      pinned: portfolioPinned,
      connectors: ["ibkr", "longbridge"],
      dataSource: { type: "http", path: "/api/portfolio" },
      metrics: [
        { id: "nw", label: "总净资产 (USD)", path: "totals.netWorthUsd", format: "usd" },
      ],
      sections: [
        {
          id: "holdings",
          title: "跨券商合并持仓",
          type: "table",
          rowsPath: "groups",
          columns: [
            { key: "underlying", label: "标的", path: "underlying", subPath: "name", align: "left", format: "text" },
            { key: "mv", label: "合并市值 (USD)", path: "marketValueUsd", align: "right", format: "usd" },
            { key: "weight", label: "仓位占比", path: "weightPct", align: "right", format: "percent" },
          ],
        },
      ],
    },
    {
      id: "insights",
      name: "运行洞察",
      shortName: "洞察",
      description: "Ownward 本地运行台账多维统计",
      icon: "chart",
      kind: "declarative",
      origin: "seed",
      enabled: true,
      pinned: false,
      controls: [
        {
          id: "window",
          param: "days",
          label: "统计窗口",
          type: "segmented",
          defaultValue: "7",
          options: [
            { value: "7", label: "7 天" },
            { value: "14", label: "14 天" },
            { value: "30", label: "30 天" },
          ],
        },
      ],
      actions: [{ label: "系统状态与用量", route: "?tab=settings&item=status" }],
      dataSource: { type: "http", path: "/api/insights" },
      metrics: [
        { id: "active-roles", label: "活跃角色", path: "totals.activeRoles", subPath: "totals.activeRolesSub", format: "integer" },
        { id: "total-tasks", label: "窗口任务数", path: "totals.totalTasks", subPath: "totals.totalTasksSub", format: "integer" },
        { id: "worktree-kb", label: "Worktree 可回收", path: "totals.worktreeReclaimableKb", subPath: "totals.worktreeSub", format: "sizeKb" },
      ],
      sections: [
        {
          id: "daily-activity",
          title: "每日任务收口趋势",
          type: "trend-bars",
          span: "full",
          rowsPath: "dailyActivity",
          xPath: "day",
          series: [
            { key: "singleTurn", label: "单轮收口", path: "singleTurn", tone: "chart-1" },
            { key: "multiTurn", label: "多轮追问", path: "multiTurn", tone: "chart-2" },
          ],
        },
        {
          id: "orchestrator-actions",
          title: "主助手与编排动作分布",
          type: "bar-list",
          span: "half",
          rowsPath: "orchestration.actions",
          labelPath: "label",
          valuePath: "value",
          secondaryPath: "sharePct",
        },
        {
          id: "role-health",
          title: "角色健康度与活跃分布",
          type: "table",
          span: "full",
          rowsPath: "roleHealth.roles",
          filters: [
            { key: "all", label: "全部" },
            { key: "dormant", label: "休眠", field: "status", equals: "dormant" },
          ],
          columns: [
            { key: "roleName", label: "角色", path: "roleName", format: "routeLink", routePath: "route", sortable: true },
            { key: "status", label: "状态", path: "status", format: "statusBadge", statusMap: { active: { label: "活跃", tone: "ok" }, dormant: { label: "休眠", tone: "idle" } } },
            { key: "tasks", label: "任务", path: "tasks", align: "right", format: "integer", sortable: true },
          ],
        },
        {
          id: "context-hotspots",
          title: "多轮追问与上下文膨胀热点",
          type: "table",
          span: "full",
          rowsPath: "friction.contextHotspots",
          columns: [
            { key: "headline", label: "任务", path: "headline", format: "routeLink", routePath: "route" },
            { key: "peak", label: "峰值上下文", path: "peakContextTokens", align: "right", format: "tokens" },
          ],
        },
      ],
    },
    {
      id: "sources",
      name: "消息与外部会话",
      shortName: "来源",
      description: "飞书消息与外部终端会话",
      icon: "send",
      kind: "sources",
      origin: "seed",
      enabled: true,
      pinned: false,
    },
  ],
});

const PORTFOLIO_FIXTURE = {
  ok: true,
  updatedAt: "2026-12-02T08:00:00Z",
  baseCurrency: "USD",
  totals: { netWorthUsd: 268000, cashUsd: 48000, marketValueUsd: 220000, unrealizedPnlUsd: 18500, connectedCount: 2, totalBrokers: 2 },
  accounts: [],
  groups: [
    {
      underlying: "NVDA.US",
      name: "NVIDIA",
      market: "US",
      marketValueUsd: 150000,
      weightPct: 55.97,
      unrealizedPnlUsd: 15000,
      equityQuantity: 1000,
      optionContracts: 2,
      brokers: ["ibkr", "longbridge"],
      legs: [],
    },
    {
      underlying: "DRAM",
      name: "Roundhill Memory ETF",
      market: "US",
      marketValueUsd: 1500,
      weightPct: 0.56,
      unrealizedPnlUsd: -300,
      equityQuantity: 13,
      optionContracts: 0,
      brokers: ["longbridge"],
      legs: [],
    },
  ],
};

beforeAll(async () => {
  for (const k of KEYS) {
    saved[k] = g[k];
    const v = (win as any)[k];
    g[k] = typeof v === "function" && /^[a-z]/.test(k) ? v.bind(win) : v;
  }
  saved.fetch = g.fetch;
  g.fetch = async (url: string, init?: RequestInit) => {
    fetchedUrls.push(String(url));
    const parsedUrl = new URL(String(url), "http://127.0.0.1:4517");
    const p = parsedUrl.pathname;
    if (p === "/api/plugins/apps") {
      return new Response(JSON.stringify({
        ok: true,
        apps: [
          { id: "ibkr", name: "IBKR 盈透证券", description: "盈透只读连接器", category: "broker", mcpUrl: "https://api.ibkr.com/v1/api/mcp-public", builtin: true, readOnly: true, status: "connected", hasRefreshToken: true },
          { id: "longbridge", name: "长桥证券 Longbridge", description: "长桥只读连接器", category: "broker", mcpUrl: "https://mcp.longbridge.com", builtin: true, readOnly: true, status: "disconnected", hasRefreshToken: false },
        ],
      }), { status: 200 });
    }
    if (p === "/api/plugins") {
      return new Response(JSON.stringify({
        ok: true,
        pluginsRoot: "~/.ownward/plugins",
        plugins: [
          {
            id: "ownup",
            name: "Ownup 量化与期权分析",
            version: "2.0.0",
            description: "只读量化分析插件",
            displayDir: "~/.ownward/plugins/ownup → ~/workspace/private/ownup",
            isSymlink: true,
            manifestFormat: "ownward",
            enabled: true,
            state: "ready",
            tools: ["ownup_signals", "ownup_option_walls"],
            larkPrefixes: [],
            roles: ["ownup", "domain-invest-life"],
            allowedCommands: ["uv", "zt"],
            hasSkill: true,
            shiftsCount: 0,
            monitorsCount: 1,
          },
        ],
      }), { status: 200 });
    }
    if (p === "/api/plugins/views") {
      return new Response(JSON.stringify(VIEWS_FIXTURE()), { status: 200 });
    }
    if (p === "/api/plugins/views/pin" && init?.method === "POST") {
      const body = JSON.parse(String(init.body || "{}"));
      portfolioPinned = !!body.pinned;
      return new Response(JSON.stringify(VIEWS_FIXTURE()), { status: 200 });
    }
    if (p === "/api/portfolio") {
      return new Response(JSON.stringify(PORTFOLIO_FIXTURE), { status: 200 });
    }
    if (p === "/api/insights") {
      const days = Number(parsedUrl.searchParams.get("days") || "7") || 7;
      return new Response(JSON.stringify(INSIGHTS_FIXTURE(days)), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  ({ h, render } = await import("preact"));
  ({ act } = await import("preact/test-utils"));
  (await import("../router.ts")).resetRouteForTests();
});

afterAll(() => {
  for (const k of Object.keys(saved)) g[k] = saved[k];
  win.close();
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(pred: () => boolean, timeoutMs = 1500) {
  const end = Date.now() + timeoutMs;
  while (!pred() && Date.now() < end) {
    await act(async () => { await sleep(25); });
  }
}

test("插件中心「已安装」展示渠道/连接器/本地插件与检查器抽屉，切到「资产总览」支持固定到左侧栏", async () => {
  const { daemonState } = await import("../state.ts");
  daemonState.value = { now: "", pid: 1, queue: 0, sources: { lark: true, github: true, gmail: false, stock: false } };
  const { pinnedViews } = await import("../state/pinned-views.ts");
  const { PluginsPage } = await import("./PluginsPage.tsx");

  const root = document.createElement("div");
  document.body.appendChild(root);
  await act(async () => { render(h(PluginsPage, {}), root); });
  await until(() => root.textContent?.includes("IBKR 盈透证券") === true && root.textContent?.includes("Ownup 量化与期权分析") === true);

  // 已安装页汇聚有效内置事件源（飞书/GitHub，已下线的 Gmail/股票不再展示）、远程 MCP 连接器与本地插件
  expect(root.querySelector('[data-channel="lark"]')).not.toBeNull();
  expect(root.querySelector('[data-channel="github"]')).not.toBeNull();
  expect(root.querySelector('[data-channel="gmail"]')).toBeNull();
  expect(root.querySelector('[data-channel="stock"]')).toBeNull();

  expect(root.querySelector('[data-app-id="ibkr"]')).not.toBeNull();
  expect(root.querySelector('[data-app-id="longbridge"]')).not.toBeNull();
  const ownupRow = root.querySelector('[data-plugin-id="ownup"]') as HTMLElement | null;
  expect(ownupRow).not.toBeNull();
  // 概览行只展示简洁能力计数，不堆砌原始软链路径
  expect(ownupRow?.textContent).toContain("2 个 MCP 工具");
  expect(ownupRow?.textContent).not.toContain("~/workspace/private/ownup");

  // 点击插件行打开检查器：1024px 空间不足时舞台内浮层，扩至 1440px 宽屏自动升级为右侧停靠列并带可拖拽分割条
  expect(root.querySelector('.nx-split-handle[data-split-pane="pluginsNav"]')).not.toBeNull();
  await act(async () => { ownupRow!.click(); });
  const insp = root.querySelector(".nx-plg-insp");
  expect(insp).not.toBeNull();
  expect(root.querySelector(".nx-plg")?.getAttribute("data-insp-mode")).toBe("overlay");
  expect(insp?.getAttribute("data-overlay")).toBe("true");
  expect(root.querySelector('.nx-split-handle[data-split-pane="pluginInspector"]')).not.toBeNull();
  await act(async () => {
    win.happyDOM.setViewport({ width: 1440, height: 900 });
    window.dispatchEvent(new Event("resize"));
  });
  expect(root.querySelector(".nx-plg")?.getAttribute("data-insp-mode")).toBe("column");
  expect(root.querySelector(".nx-plg-insp")?.getAttribute("data-overlay")).toBeNull();
  expect(insp?.textContent).toContain("ownup_signals");
  expect(insp?.textContent).toContain("ownup_option_walls");
  expect(insp?.textContent).toContain("domain-invest-life");
  expect(insp?.textContent).toContain("~/workspace/private/ownup");

  // 按 Escape 关闭检查器
  await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
  expect(root.querySelector(".nx-plg-insp")).toBeNull();

  // 点击左侧目录「资产总览」视图标签，切换至通用声明式看板渲染器，并支持收起/展开目录释放横向空间
  const portfolioTab = root.querySelector('[data-view-tab="portfolio"]') as HTMLElement | null;
  expect(portfolioTab).not.toBeNull();
  await act(async () => { portfolioTab!.click(); });
  await until(() => root.textContent?.includes("$268,000.00") === true);

  const collapseNav = root.querySelector('[data-act="collapse-plugins-nav"]') as HTMLElement | null;
  expect(collapseNav).not.toBeNull();
  await act(async () => { collapseNav!.click(); });
  expect(root.querySelector(".nx-plg")?.getAttribute("data-nav-collapsed")).toBe("true");
  const expandNav = root.querySelector('[data-act="expand-plugins-nav"]') as HTMLElement | null;
  expect(expandNav).not.toBeNull();
  await act(async () => { expandNav!.click(); });
  expect(root.querySelector(".nx-plg")?.getAttribute("data-nav-collapsed")).toBeNull();

  expect(root.textContent).toContain("NVDA.US");
  expect(root.textContent).toContain("$150,000.00");
  expect(root.textContent).toContain("56.0%");
  expect(root.textContent).toContain("0.6%");

  const callbackChannel = new BroadcastChannel("ownward-oauth");
  try {
    callbackChannel.postMessage({ type: "ownward-oauth-complete", ok: true, appId: "ibkr" });
    await until(() => fetchedUrls.includes("/api/portfolio?refresh=1"));
    expect(fetchedUrls).toContain("/api/portfolio?refresh=1");
  } finally {
    callbackChannel.close();
  }

  // 点击「固定到左侧栏」后，全局 pinnedViews 信号同步更新
  expect(pinnedViews.value).toEqual([]);
  const pinBtn = [...root.querySelectorAll("button")].find((b) => b.textContent?.includes("固定到左侧栏")) as HTMLElement | undefined;
  expect(pinBtn).toBeDefined();
  await act(async () => { pinBtn!.click(); });
  await until(() => pinnedViews.value.some((p) => p.id === "portfolio"));
  expect(pinnedViews.value[0]?.name).toBe("资产总览");

  // 切换到声明式「运行洞察」视图：验证时间窗控件、趋势柱图/表格切换、横向分布条、筛选/排序表与站内任务直达
  const insightsTab = root.querySelector('[data-view-tab="insights"]') as HTMLElement | null;
  expect(insightsTab).not.toBeNull();
  await act(async () => { insightsTab!.click(); });
  await until(() => root.textContent?.includes("512 MB") === true && root.textContent?.includes("Core Owner") === true);

  // 趋势图无硬编码十六进制色且支持切到表格视图
  const trendSec = root.querySelector('[data-section-id="daily-activity"]')!;
  expect(trendSec.querySelector(".nx-dv-svg")?.innerHTML).not.toMatch(/#[0-9a-f]{6}/i);
  const trendToggle = trendSec.querySelector("header button") as HTMLElement;
  await act(async () => { trendToggle.click(); });
  expect(trendSec.querySelectorAll("tbody tr").length).toBe(2);

  // 横向分布条支持切到表格
  const barSec = root.querySelector('[data-section-id="orchestrator-actions"]')!;
  expect(barSec.querySelectorAll(".nx-dv-bar-row").length).toBe(2);
  const barToggle = barSec.querySelector("header button") as HTMLElement;
  await act(async () => { barToggle.click(); });
  expect(barSec.querySelectorAll("tbody tr").length).toBe(2);

  // 切换时间窗 7 天 → 30 天：重新请求 /api/insights?days=30 且数值刷新
  const btn30 = root.querySelector('[data-control="days"][data-value="30"]') as HTMLElement;
  expect(btn30).not.toBeNull();
  await act(async () => { btn30.click(); });
  await until(() => fetchedUrls.some((u) => u.includes("/api/insights?days=30")) && root.querySelector('[data-metric-id="total-tasks"] .nx-dv-kpi-val')?.textContent === "48");

  // 角色健康度筛选「休眠」只剩休眠角色，且 integer 保留 0 不变 "—"
  const roleSec = root.querySelector('[data-section-id="role-health"]')!;
  const dormantBtn = [...roleSec.querySelectorAll('[role="tab"]')].find((b) => b.textContent?.includes("休眠")) as HTMLElement;
  await act(async () => { dormantBtn.click(); });
  expect(roleSec.querySelectorAll("tbody tr").length).toBe(1);
  expect(roleSec.textContent).toContain("休眠专家");
  expect(roleSec.querySelector("tbody tr td:last-child")?.textContent).toBe("0");

  // 点击热点任务直达原会话
  const hotLink = root.querySelector('[data-section-id="context-hotspots"] a.nx-dv-link') as HTMLAnchorElement;
  expect(hotLink?.getAttribute("href")).toBe("?tab=work&item=20261205-hot1");
  await act(async () => { hotLink.click(); });
  const { route } = await import("../router.ts");
  expect([route.value.tab, route.value.item]).toEqual(["work", "20261205-hot1"]);

  render(null, root);
});

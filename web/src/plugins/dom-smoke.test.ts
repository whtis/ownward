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
let portfolioPinned = false;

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
    const p = String(url).split("?")[0];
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

  // 点击插件行打开侧滑检查器抽屉，完整展示 MCP 工具、角色与安装路径
  await act(async () => { ownupRow!.click(); });
  const insp = root.querySelector(".nx-plg-insp");
  expect(insp).not.toBeNull();
  expect(insp?.textContent).toContain("ownup_signals");
  expect(insp?.textContent).toContain("ownup_option_walls");
  expect(insp?.textContent).toContain("domain-invest-life");
  expect(insp?.textContent).toContain("~/workspace/private/ownup");

  // 按 Escape 关闭检查器抽屉
  await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
  expect(root.querySelector(".nx-plg-insp")).toBeNull();

  // 点击左侧目录「资产总览」视图标签，切换至通用声明式看板渲染器
  const portfolioTab = root.querySelector('[data-view-tab="portfolio"]') as HTMLElement | null;
  expect(portfolioTab).not.toBeNull();
  await act(async () => { portfolioTab!.click(); });
  await until(() => root.textContent?.includes("$268,000.00") === true);

  expect(root.textContent).toContain("NVDA.US");
  expect(root.textContent).toContain("$150,000.00");
  expect(root.textContent).toContain("56.0%");
  expect(root.textContent).toContain("0.6%");

  // 点击「固定到左侧栏」后，全局 pinnedViews 信号同步更新
  expect(pinnedViews.value).toEqual([]);
  const pinBtn = [...root.querySelectorAll("button")].find((b) => b.textContent?.includes("固定到左侧栏")) as HTMLElement | undefined;
  expect(pinBtn).toBeDefined();
  await act(async () => { pinBtn!.click(); });
  await until(() => pinnedViews.value.some((p) => p.id === "portfolio"));
  expect(pinnedViews.value[0]?.name).toBe("资产总览");

  render(null, root);
});

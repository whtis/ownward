// 设置 → 用量冒烟（happy-dom）：固定 fixture 渲染 UsageSection，断言指标牌 / 图例 / 两张图 / 表格 / 覆盖率提示 / 跳任务的链接，
// 以及 404（统计接口还没就绪 + 重试）、读失败、全 0 三种状态都有话（规则 9）。装法照同目录 gaps-dom-smoke.test.ts。
import { afterAll, beforeAll, expect, test } from "bun:test";
import { Window } from "happy-dom";

const win = new Window({ url: "http://127.0.0.1:4517/?tab=settings&item=usage" });
const g = globalThis as any;
const KEYS = ["window", "document", "navigator", "location", "history", "localStorage", "sessionStorage", "HTMLElement", "HTMLInputElement", "HTMLSelectElement",
  "Element", "Node", "Text", "Event", "KeyboardEvent", "MouseEvent", "CustomEvent", "matchMedia", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "addEventListener", "removeEventListener", "dispatchEvent", "DocumentFragment", "SVGElement"];
const saved: Record<string, unknown> = {};
const calls: string[] = [];
let reply: (url: string) => { status: number; body: unknown };
let h: any, render: any, act: any;

const Z = { cacheReadTokens: 0, cacheCreateTokens: 0, costUsd: null };
const day = (d: string, i: number, o: number, turns: number, costUsd: number | null = null) => ({ day: d, turns, inputTokens: i, cacheReadTokens: Math.round(i * 0.8), cacheCreateTokens: Math.round(i * 0.05), outputTokens: o, costUsd, tasks: 1, sessions: 2 });
const STATS = {
  days: 7, from: "2026-10-31", to: "2026-11-06", generatedAt: "2026-11-06T09:41:00Z",
  totals: { turns: 120, inputTokens: 18_400_000, cacheReadTokens: 15_000_000, cacheCreateTokens: 900_000, outputTokens: 310_000, costUsd: 42.5, sessions: 14, tasks: 6, consults: 9, dispatches: 4 },
  byDay: [day("2026-10-31", 0, 0, 0), day("2026-11-01", 1_200_000, 20_000, 8, 2.1), day("2026-11-02", 3_400_000, 60_000, 20, 7), day("2026-11-03", 2_000_000, 30_000, 15),
    day("2026-11-04", 5_100_000, 90_000, 35, 12.4), day("2026-11-05", 4_000_000, 70_000, 25, 10), day("2026-11-06", 2_700_000, 40_000, 17, 11)],
  byRole: [
    { roleId: "erp", roleName: "ERP", turns: 50, inputTokens: 8_000_000, outputTokens: 120_000, tasks: 3, ...Z, costUsd: 20 },
    { roleId: "", roleName: "", turns: 30, inputTokens: 5_000_000, outputTokens: 90_000, tasks: 2, ...Z },
    { roleId: "web", roleName: "web-portal", turns: 40, inputTokens: 5_400_000, outputTokens: 100_000, tasks: 1, ...Z, costUsd: 22.5 },
  ],
  byModel: [{ model: "claude-opus-4-5", turns: 90, inputTokens: 15_000_000, outputTokens: 250_000, ...Z, costUsd: 42.5 }, { model: "", turns: 30, inputTokens: 3_400_000, outputTokens: 60_000, ...Z }],
  byKind: [{ kind: "task", sessions: 6, turns: 70, inputTokens: 11_000_000, outputTokens: 200_000, ...Z, costUsd: 30 }, { kind: "org-main", sessions: 1, turns: 30, inputTokens: 5_000_000, outputTokens: 80_000, ...Z, costUsd: 12.5 }, { kind: "chat", sessions: 7, turns: 20, inputTokens: 2_400_000, outputTokens: 30_000, ...Z }],
  topSessions: [
    { sessionId: "s1", taskId: "20261104-ab12", title: "修登录页跳转", roleName: "web-portal", kind: "task", lastAt: "2026-11-06T08:00:00Z", turns: 30, inputTokens: 4_000_000, outputTokens: 60_000, ...Z, costUsd: 9.87 },
    { sessionId: "s2", taskId: "", title: "", roleName: "", kind: "org-main", lastAt: "2026-11-01T08:00:00Z", turns: 12, inputTokens: 1_000_000, outputTokens: 9_000, ...Z },
  ],
  coverage: { turns: 120, turnsWithModel: 90, turnsWithCost: 90, firstDetailedAt: "2026-11-02T00:00:00Z" },
};
const EMPTY = { ...STATS, totals: { turns: 0, inputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0, outputTokens: 0, costUsd: null, sessions: 0, tasks: 0, consults: 0, dispatches: 0 },
  byDay: STATS.byDay.map((d) => ({ ...d, inputTokens: 0, outputTokens: 0, turns: 0, cacheReadTokens: 0, cacheCreateTokens: 0, costUsd: null, tasks: 0, sessions: 0 })), byRole: [], byModel: [], byKind: [], topSessions: [], coverage: { turns: 0, turnsWithModel: 0, turnsWithCost: 0, firstDetailedAt: null } };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeAll(async () => {
  for (const k of KEYS) { saved[k] = g[k]; const v = (win as any)[k]; g[k] = typeof v === "function" && /^[a-z]/.test(k) ? v.bind(win) : v; }
  saved.fetch = g.fetch;
  g.fetch = async (url: string) => {
    calls.push(String(url));
    const r = reply(String(url));
    return new Response(typeof r.body === "string" ? r.body : JSON.stringify(r.body), { status: r.status });
  };
  ({ h, render } = await import("preact"));
  ({ act } = await import("preact/test-utils"));
  (await import("../router.ts")).resetRouteForTests();
});
afterAll(() => { for (const k of Object.keys(saved)) g[k] = saved[k]; win.close(); });

async function mount() {
  const { UsageSection } = await import("./UsageSection.tsx");
  const root = document.createElement("div"); document.body.appendChild(root);
  await act(async () => { render(h(UsageSection, {}), root); await sleep(20); });
  await settle();   // 取数在 effect 里发：act 收尾才跑 effect，回包要再等一拍
  return root;
}
const settle = () => act(async () => { await sleep(30); });
const click = async (el: Element | null | undefined) => { expect(el).toBeTruthy(); await act(async () => { (el as HTMLElement).click(); await sleep(20); }); await settle(); };
const text = (el: Element | null | undefined) => (el?.textContent || "").replace(/\s+/g, " ").trim();

test("有数据：指标牌、图例、每天柱、按角色条、两张小表、会话表、覆盖率提示都在；7 / 30 天切换重新取数", async () => {
  reply = () => ({ status: 200, body: STATS });
  calls.length = 0;
  const root = await mount();
  expect(calls).toEqual(["/api/stats?days=7"]);
  // 控件行：7 天按下、范围、更新于
  const wins = [...root.querySelectorAll(".nx-use-win-b")];
  expect(wins.map((b) => [text(b), b.getAttribute("aria-pressed")])).toEqual([["7 天", "true"], ["30 天", "false"]]);
  expect(text(root.querySelector(".nx-use-bar"))).toContain("2026-10-31 至 2026-11-06");
  expect(text(root.querySelector(".nx-use-bar"))).toContain("更新于");
  // 指标牌：7 块；token 合计 = 输入 + 输出；费用两位小数；了解情况 / 派发
  const tiles = [...root.querySelectorAll(".nx-use-tile")].map((x) => [text(x.querySelector(".nx-use-tile-k")), text(x.querySelector(".nx-use-tile-v"))]);
  expect(tiles).toEqual([["token 合计", "18.7M"], ["折算费用", "$42.50"], ["轮次", "120"], ["会话", "14"], ["任务", "6"], ["了解情况", "9"], ["派发", "4"]]);
  // 这份 fixture 新老记录混着（90/120 轮有明细）：不拆缓存，退回「输入 · 输出」（硬拆会把老记录的缓存算成直接输入）
  expect(text(root.querySelector(".nx-use-tile"))).toContain("输入 18.4M · 输出 310.0k");
  expect(text(root.querySelector(".nx-use-tile"))).not.toContain("直接输入");
  expect(text(root.querySelectorAll(".nx-use-tile")[1])).toContain("只含 90/120 轮");
  // 图 1：图例两项、7 个命中区、0 那天没有柱段；颜色走 CSS 类（不在 SVG 里写死十六进制）
  expect([...root.querySelectorAll(".nx-use-legend > span")].map(text)).toEqual(["输入（含缓存）", "输出"]);
  const svg = root.querySelector(".nx-use-svg")!;
  expect(svg.querySelectorAll(".nx-use-hit").length).toBe(7);
  expect(svg.querySelectorAll(".nx-use-col")[0]!.querySelectorAll("path").length).toBe(0);
  expect(svg.querySelectorAll("path.nx-use-s1").length).toBe(6);
  expect(svg.querySelectorAll("path.nx-use-s2").length).toBe(6);
  expect(svg.innerHTML).not.toMatch(/#[0-9a-f]{6}/i);
  // 悬停 / 聚焦一根柱：提示列出那天的输入、缓存拆分、输出
  await act(async () => { svg.querySelectorAll(".nx-use-hit")[4]!.dispatchEvent(new Event("focus")); await sleep(5); });
  const tip = text(root.querySelector(".nx-use-plot .nx-use-tip"));
  expect(tip).toContain("2026-11-04");
  expect(tip).toContain("5.1M 输入（含缓存）");
  expect(tip).toContain("缓存读 4.1M · 写 255.0k");
  expect(tip).toContain("90.0k 输出");
  // 表格视图：每天一行
  const dayPanel = [...root.querySelectorAll(".nx-set-panel")].find((p) => text(p.querySelector("h3")) === "每天 token")!;
  await click(dayPanel.querySelector(".nx-set-panel-acts button"));
  expect(dayPanel.querySelectorAll("tbody tr").length).toBe(7);
  expect(text(dayPanel.querySelector("tbody tr:nth-child(5)"))).toContain("2026-11-04");
  // 图 2：按 token 降序，没角色的写人话
  const roles = [...root.querySelectorAll(".nx-use-role")].map((li) => [text(li.querySelector(".nx-use-role-n")), text(li.querySelector(".nx-use-role-v"))]);
  expect(roles).toEqual([["ERP", "8.1M"], ["web-portal", "5.5M"], ["没角色（手工派发、聊天）", "5.1M"]]);
  // 小表：模型空 =「未知（旧记录）」；类型映射
  const model = [...root.querySelectorAll(".nx-set-panel")].find((p) => text(p.querySelector("h3")) === "按模型")!;
  expect([...model.querySelectorAll("tbody tr td:first-child")].map(text)).toEqual(["claude-opus-4-5", "未知（旧记录）"]);
  const kind = [...root.querySelectorAll(".nx-set-panel")].find((p) => text(p.querySelector("h3")) === "按类型")!;
  expect([...kind.querySelectorAll("tbody tr td:first-child")].map(text)).toEqual(["任务", "Ownward 主会话", "聊天"]);
  // 会话表：有 taskId 的标题是链接（站内地址），没有的照写「(无标题)」，费用 null 是「—」
  const top = [...root.querySelectorAll(".nx-set-panel")].find((p) => text(p.querySelector("h3")) === "用量最多的会话")!;
  const link = top.querySelector("a.nx-use-link") as HTMLAnchorElement;
  expect([text(link), link.getAttribute("href")]).toEqual(["修登录页跳转", "?tab=work&item=20261104-ab12"]);
  const row2 = [...top.querySelectorAll("tbody tr")][1]!;
  expect(text(row2)).toContain("(无标题)");
  expect(text(row2)).toContain("Ownward 主会话");
  expect(text(row2)).toContain("—");
  // 覆盖率提示
  expect(text(root.querySelector('.nx-use-note[data-kind="coverage"]'))).toContain("有 30/120 轮是升级前的老记录");
  // 点链接 → 跳到那件任务
  await click(link);
  const { route } = await import("../router.ts");
  expect([route.value.tab, route.value.item]).toEqual(["work", "20261104-ab12"]);
  // 切 30 天：重新取数
  await click(wins[1]);
  expect(calls[calls.length - 1]).toBe("/api/stats?days=30");
  expect(root.querySelector(".nx-use-win-b[data-on]")?.textContent).toBe("30 天");
  render(null, root);
});

test("接口 404：照实说「统计接口还没就绪」并给重试；重试成功就出数", async () => {
  reply = () => ({ status: 404, body: "not found" });
  const root = await mount();
  expect(root.querySelector(".nx-use-tiles")).toBeNull();
  const st = root.querySelector('.nx-state[data-state="missing"]');
  expect(text(st)).toContain("统计接口还没就绪");
  reply = () => ({ status: 200, body: STATS });
  await click(st!.querySelector("button"));
  expect(root.querySelectorAll(".nx-use-tile").length).toBe(7);
  render(null, root);
});

test("全有明细：token 合计牌拆三段——输入 18.4M 里 15.9M 是缓存读写，直接输入只剩 2.5M", async () => {
  reply = () => ({ status: 200, body: { ...STATS, coverage: { turns: 120, turnsWithModel: 120, turnsWithCost: 120, firstDetailedAt: "2026-10-01T00:00:00Z" } } });
  const root = await mount();
  expect(text(root.querySelector(".nx-use-tile"))).toContain("直接输入 2.5M · 缓存读写 15.9M · 输出 310.0k");
  expect(root.querySelector('.nx-use-note[data-kind="coverage"]')).toBeNull();
  render(null, root);
});

test("老记录没拆缓存（读写全 0）：token 合计牌退回「输入 · 输出」两段", async () => {
  reply = () => ({ status: 200, body: { ...STATS, totals: { ...STATS.totals, cacheReadTokens: 0, cacheCreateTokens: 0 } } });
  const root = await mount();
  expect(text(root.querySelector(".nx-use-tile"))).toContain("输入 18.4M · 输出 310.0k");
  expect(text(root.querySelector(".nx-use-tile"))).not.toContain("缓存");
  render(null, root);
});

test("读失败（500 / 不是统计形状）说原因；全 0 说「这 N 天没有用量」，不画空图", async () => {
  reply = () => ({ status: 500, body: { msg: "stats 炸了" } });
  let root = await mount();
  expect(text(root.querySelector('.nx-state[data-state="error"]'))).toContain("读不到用量：500 stats 炸了");
  render(null, root);
  reply = () => ({ status: 200, body: { ok: true } });
  root = await mount();
  expect(text(root.querySelector('.nx-state[data-state="error"]'))).toContain("统计接口回的不是用量数据");
  render(null, root);
  reply = () => ({ status: 200, body: EMPTY });
  root = await mount();
  expect(text(root.querySelector('.nx-state[data-state="empty"]'))).toBe("这 7 天没有用量");
  expect(root.querySelector(".nx-use-svg")).toBeNull();
  render(null, root);
});

test("V4 无了解情况数据时隐藏 0 牌；系统状态分节支持在「运行状态」与「用量统计」间切换并直达运行洞察", async () => {
  reply = (url) => {
    if (url.startsWith("/api/stats")) return { status: 200, body: { ...STATS, totals: { ...STATS.totals, consults: 0 } } };
    if (url.startsWith("/api/schedules")) return { status: 200, body: [] };
    if (url.startsWith("/api/logs")) return { status: 200, body: { lines: [] } };
    return { status: 200, body: {} };
  };
  const { StatusSection } = await import("./StatusSection.tsx");
  const { statusSubTab } = await import("./status-tab.ts");
  statusSubTab.value = "runtime";
  const root = document.createElement("div");
  document.body.appendChild(root);
  await act(async () => { render(h(StatusSection, {}), root); await sleep(20); });
  expect(root.querySelector('[data-status-tab="runtime"]')?.getAttribute("aria-selected")).toBe("true");
  await click(root.querySelector('[data-status-tab="usage"]'));
  expect(root.querySelector('[data-status-tab="usage"]')?.getAttribute("aria-selected")).toBe("true");
  const tileKeys = [...root.querySelectorAll(".nx-use-tile-k")].map(text);
  expect(tileKeys).not.toContain("了解情况");
  expect(tileKeys).toContain("token 合计");
  await click(root.querySelector('[data-act="open-insights"]'));
  const { route } = await import("../router.ts");
  expect([route.value.tab, route.value.item]).toEqual(["plugins", "insights"]);
  render(null, root);
});

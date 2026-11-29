// 设置页冒烟（happy-dom）：分节导航改地址；通用 · 语言切英文 → 写 localStorage ownward-lang 并上报 /api/ui/lang，然后才重载；
// 皮肤卡点了写 ownward-skin-boot。verify.sh 在 web/ 下单独一个进程跑（WEB_DOM_TEST_FILES）。
import { afterAll, beforeAll, expect, test } from "bun:test";
import { Window } from "happy-dom";

const win = new Window({ url: "http://127.0.0.1:4517/next/?tab=settings&item=general" });
const g = globalThis as any;
const KEYS = ["window", "document", "navigator", "location", "history", "localStorage", "sessionStorage", "HTMLElement", "HTMLTextAreaElement", "HTMLInputElement", "HTMLSelectElement", "HTMLDialogElement",
  "Element", "Node", "Text", "Event", "KeyboardEvent", "MouseEvent", "CustomEvent", "matchMedia", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "addEventListener", "removeEventListener", "dispatchEvent", "DocumentFragment", "SVGElement", "Image"];
const saved: Record<string, unknown> = {};
const calls: { url: string; body: any }[] = [];
let h: any, render: any, act: any;
const reply = (url: string): unknown => {
  if (url === "/api/skins") return [];
  if (url === "/api/ui/lang") return { ok: true, lang: "en" };
  if (url === "/api/settings/schema") return { version: 2, nodes: {} };
  if (url === "/api/settings/effective") return { schemaVersion: 2, sourceDigest: "d", effective: {}, override: {}, provenance: {} };
  if (url === "/api/settings/operations/current") return { operation: null };
  if (url === "/api/skills") return { ok: true, managedRoot: "~/.ownward/skills", roots: { ownward: "~/.ownward/skills", claude: "~/.claude/skills", codex: "~/.codex/skills", agents: "~/.agents/skills" }, skills: [], scannedAt: "2026-11-29T00:00:00Z" };
  if (url === "/api/plugins") return {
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
  };
  if (url === "/api/plugins/oncall-triage/toggle") return {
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
  };
  return { ok: true };
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeAll(async () => {
  for (const k of KEYS) { saved[k] = g[k]; const v = (win as any)[k]; g[k] = typeof v === "function" && /^[a-z]/.test(k) ? v.bind(win) : v; }
  saved.fetch = g.fetch;
  g.fetch = async (url: string, init?: RequestInit) => {
    const u = String(url).split("?")[0]!;
    calls.push({ url: u, body: init?.body ? JSON.parse(String(init.body)) : null });
    return new Response(JSON.stringify(reply(u)), { status: 200 });
  };
  ({ h, render } = await import("preact"));
  ({ act } = await import("preact/test-utils"));
  // 整目录合跑时 router.ts 是上一个文件加载的：按这个文件的 location 重来一遍（评审 L1）
  (await import("../router.ts")).resetRouteForTests();
});
afterAll(() => { for (const k of Object.keys(saved)) g[k] = saved[k]; win.close(); });

// 分节是按需 chunk（SettingsPage.tsx BODY）：挂上以后等那一节真的出来，不按固定毫秒猜
const until = async (pred: () => unknown) => { for (let i = 0; i < 150 && !pred(); i++) await act(async () => { await sleep(20); }); expect(!!pred()).toBe(true); };
const mount = async (node: unknown) => { const root = document.createElement("div"); document.body.appendChild(root); await act(() => render(node, root)); return root; };

test("通用 · 语言：切 English → localStorage ownward-lang=en、POST /api/ui/lang {lang:en}，上报回来才重载", async () => {
  const { SettingsPage } = await import("./SettingsPage.tsx");
  const lang = await import("./lang.ts");
  let reloaded = 0, langPostedBeforeReload = false;
  lang.page.reload = () => { reloaded++; langPostedBeforeReload = calls.some((c) => c.url === "/api/ui/lang"); };
  const root = await mount(h(SettingsPage, {}));
  await until(() => root.querySelector("#nx-set-lang"));
  expect(root.querySelector("#nx-set-title")?.textContent).toBe("通用");
  const sel = root.querySelector("#nx-set-lang") as HTMLSelectElement;
  expect(sel).not.toBeNull();
  calls.length = 0;
  await act(async () => { sel.value = "en"; sel.dispatchEvent(new Event("change", { bubbles: true })); await sleep(30); });
  expect(localStorage.getItem("ownward-lang")).toBe("en");
  expect(calls.find((c) => c.url === "/api/ui/lang")?.body).toEqual({ lang: "en" });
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

test("Skills 分节：展示外部插件面板并支持启停切换", async () => {
  const { SettingsPage } = await import("./SettingsPage.tsx");
  const root = await mount(h(SettingsPage, {}));
  const btn = [...root.querySelectorAll(".nx-set-nav-item")].find((b) => b.getAttribute("data-section") === "skills") as HTMLElement;
  await act(async () => { btn.click(); await sleep(20); });
  await until(() => root.querySelector('[data-plugin-id="oncall-triage"]'));
  const row = root.querySelector('[data-plugin-id="oncall-triage"]') as HTMLElement;
  expect(row.textContent).toContain("线上工单初筛助手");
  expect(row.textContent).toContain("oncall_triage_case");
  calls.length = 0;
  const toggleBtn = [...row.querySelectorAll("button")].find((b) => b.textContent?.includes("停用插件")) as HTMLElement;
  await act(async () => { toggleBtn.click(); await sleep(20); });
  expect(calls.find((c) => c.url === "/api/plugins/oncall-triage/toggle")?.body).toEqual({ enabled: false });
  await until(() => row.textContent?.includes("插件已停用"));
  render(null, root);
});

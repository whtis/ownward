// 设置页按「我想改什么」重排（2026-11-09）冒烟：17 节都画得出来，且每个可编辑字段都真的画在它归的那一节（data-field）；
// 模型节改派发默认引擎，模型 / 深度选项跟着变；功能节的「用的模型」只读行跳到模型节并定位高亮；?field= 定位（在「高级」里也展开）；
// 旧地址（item=engines / worktrees）转新节；⌘K 搜「评审」直达「跳过的段」；定位只一次（清空搜索不抢焦点），同一项再点能再高亮。schema 用 config.default.json 现场生成，同 findable-dom-smoke。
import { afterAll, beforeAll, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { buildSettingsSchema } from "../../../src/config/schema.ts";

const win = new Window({ url: "http://127.0.0.1:4517/?tab=settings&item=engines&field=%2Fllm%2Fengine" });
const g = globalThis as any;
const KEYS = ["window", "document", "navigator", "location", "history", "localStorage", "sessionStorage", "HTMLElement", "HTMLTextAreaElement", "HTMLInputElement", "HTMLSelectElement", "HTMLDialogElement", "HTMLDetailsElement",
  "Element", "Node", "Text", "Event", "KeyboardEvent", "MouseEvent", "CustomEvent", "matchMedia", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "addEventListener", "removeEventListener", "dispatchEvent", "DocumentFragment", "SVGElement", "Image"];
const saved: Record<string, unknown> = {};
let h: any, render: any, act: any;
const CONF = await Bun.file(new URL("../../../config.default.json", import.meta.url)).json();
const SCHEMA = buildSettingsSchema(CONF);
const requests: { path: string; method: string }[] = [];
const CATALOG = {
  claude: { label: "Claude Code", source: "cli-help", models: ["opus", "sonnet", "haiku"], efforts: ["low", "medium", "high", "xhigh", "max"] },
  codex: { label: "Codex", source: "cli-models", defaultModel: "gpt-5.6-sol", models: [{ slug: "gpt-5.6-sol", displayName: "GPT-5.6-Sol", efforts: ["low", "medium", "high", "xhigh", "max", "ultra"], defaultEffort: "low" }] },
  codebuddy: { label: "CodeBuddy", source: "cli-help", models: ["hy4std"], efforts: ["minimal", "low", "medium", "high", "xhigh", "max"] },
  agy: { label: "Antigravity", source: "cli-models", defaultModel: "gemini-4-carbon", models: ["gemini-4-carbon"], efforts: ["low", "medium", "high"], modelEfforts: { "gemini-4-carbon": ["low", "medium", "high"] }, modelInfo: { "gemini-4-carbon": { displayName: "Gemini 4 Carbon", defaultEffort: "medium" } } },
  pi: { label: "pi", source: "disabled", models: [], efforts: ["off", "minimal", "low", "medium", "high", "xhigh", "max"] },
  enabled: { claude: true, codex: true, codebuddy: true, agy: true, pi: false },
};
const reply = (url: string): unknown => {
  if (url === "/api/turn-memory") return { receipts: [] };
  if (url === "/api/providers/catalog") return CATALOG;
  if (url === "/api/config/schema" || url === "/api/settings/schema") return SCHEMA;
  if (url === "/api/config/effective" || url === "/api/settings/effective") return { schemaVersion: 2, sourceDigest: "d", effective: CONF, override: {}, provenance: {} };
  if (url === "/api/settings/operations/current") return { operation: null };
  if (url === "/api/config/validate" || url === "/api/settings/validate") return { valid: true, issues: [], normalizedPatches: [] };
  if (url === "/api/logs") return { lines: [] };
  if (url === "/api/work/items") return { items: [] };
  if (url === "/api/skills") return { ok: true, managedRoot: "~/.ownward/skills", roots: { ownward: "~/.ownward/skills", claude: "~/.claude/skills", codex: "~/.codex/skills", agents: "~/.agents/skills" }, skills: [], scannedAt: "2026-11-09T00:00:00Z" };
  if (url === "/api/plugins") return { ok: true, pluginsRoot: "~/.ownward/plugins", plugins: [] };
  if (url === "/api/skills/registry") return { revision: "g", updatedAt: "2026-11-09T00:00:00Z", skills: [] };
  if (["/api/schedules", "/api/approvals", "/api/decisions", "/api/routines/rules", "/api/skills/transactions", "/api/skills/requests", "/api/skins"].includes(url)) return [];
  return { ok: true };
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeAll(async () => {
  for (const k of KEYS) { saved[k] = g[k]; const v = (win as any)[k]; g[k] = typeof v === "function" && /^[a-z]/.test(k) ? v.bind(win) : v; }
  saved.fetch = g.fetch;
  g.fetch = async (url: string, init?: RequestInit) => {
    const path = String(url).split("?")[0]!; requests.push({ path, method: init?.method || "GET" });
    return new Response(JSON.stringify(reply(path)), { status: 200 });
  };
  ({ h, render } = await import("preact"));
  ({ act } = await import("preact/test-utils"));
  (await import("../router.ts")).resetRouteForTests();
});
afterAll(() => { for (const k of Object.keys(saved)) g[k] = saved[k]; win.close(); });

const until = async (pred: () => unknown) => { for (let i = 0; i < 150 && !pred(); i++) await act(async () => { await sleep(20); }); expect(!!pred()).toBe(true); };
const mount = async (node: unknown) => { const root = document.createElement("div"); document.body.appendChild(root); await act(() => render(node, root)); return root; };
const at = (root: Element, ptr: string) => root.querySelector(`.nx-set-body [data-field~="${ptr}"]`) as HTMLElement | null;

test("旧地址：首屏 ?tab=settings&item=engines&field= → 模型节，field 留着，滚到「后台 AI 引擎」（在「高级」里，展开）并高亮", async () => {
  const { SettingsPage } = await import("./SettingsPage.tsx");
  const root = await mount(h(SettingsPage, {}));
  await until(() => at(root, "/llm/engine")?.getAttribute("data-flash"));
  expect(root.querySelector("#nx-set-title")?.textContent).toBe("模型");
  const el = at(root, "/llm/engine")!;
  expect(el.closest("details")?.open).toBe(true);
  expect(document.activeElement).toBe(el.querySelector("select"));
  expect(location.search).toBe("?tab=settings&item=models");   // 定位完 field 摘掉（只定位一次）
  // 运行中别处写了旧 id（item=worktrees）：地址就地换成 dispatch
  const { navigate } = await import("../router.ts");
  await act(async () => { navigate({ item: "worktrees" }); await sleep(20); });
  await until(() => location.search === "?tab=settings&item=dispatch");
  expect(root.querySelector("#nx-set-title")?.textContent).toBe("派发");
  render(null, root);
});

test("五组 11 节：导航有组头；每节都画得出来，且归到它的每个可编辑字段都在那一节里（含「高级」）", async () => {
  const { SettingsPage } = await import("./SettingsPage.tsx");
  const { SETTINGS_SECTIONS } = await import("./sections.ts");
  const { placeOf } = await import("./placement.ts");
  const { flattenSchema } = await import("./control-model.ts");
  const { navigate } = await import("../router.ts");
  const root = await mount(h(SettingsPage, {}));
  expect([...root.querySelectorAll(".nx-set-nav-gh")].map((x) => x.textContent)).toEqual(["常用", "工作怎么做", "接到外面", "系统（少碰）", "状态"]);
  expect([...root.querySelectorAll(".nx-set-nav-item")].map((x) => x.getAttribute("data-section"))).toEqual(SETTINGS_SECTIONS.map((s) => s.id));
  const fields = flattenSchema(SCHEMA as any).filter((f) => f.metadata?.editable);
  for (const s of SETTINGS_SECTIONS) {
    await act(async () => { navigate({ item: s.id, field: null }); await sleep(10); });
    await until(() => root.querySelector("#nx-set-title")?.textContent === s.label && !root.querySelector('.nx-set-body > .nx-state[data-state="loading"]'));
    expect(root.querySelector('.nx-set-body [data-act="reload"]')).toBeNull();   // chunk 没载失败
    const want = fields.filter((f) => placeOf(f.pointer)?.[0] === s.id).map((f) => f.pointer);
    if (!want.length) continue;
    const shownNow = () => {
      for (const d of root.querySelectorAll<HTMLDetailsElement>(".nx-set-body details.nx-set-details")) d.open = true;
      return new Set([...root.querySelectorAll(".nx-set-body [data-field]")].flatMap((x) => x.getAttribute("data-field")!.split(" ")));
    };
    // 自选这类面板要等自己的接口回来才画出 data-field
    for (let i = 0; i < 100 && !want.every((p) => shownNow().has(p)); i++) await act(async () => { await sleep(20); });
    const shown = shownNow();
    expect({ s: s.id, missing: want.filter((p) => !shown.has(p)) }).toEqual({ s: s.id, missing: [] });
    // 一个设置只住一处：别的节的字段不出现在这一节
    expect({ s: s.id, extra: [...shown].filter((p) => placeOf(p)?.[0] !== s.id) }).toEqual({ s: s.id, extra: [] });
  }
  render(null, root);
});

test("模型节：改派发默认引擎为 codex → 派发默认模型跟着换成 codex 的默认，选项也是 codex 的模型", async () => {
  const { SettingsPage } = await import("./SettingsPage.tsx");
  const { draft, discardDraft } = await import("./control-store.ts");
  const { navigate } = await import("../router.ts");
  discardDraft();
  await act(async () => { navigate({ item: "models", field: null }); await sleep(10); });
  const root = await mount(h(SettingsPage, {}));
  try {
    await until(() => at(root, "/dispatch/defaults/provider")?.querySelector("select"));
    const sel = at(root, "/dispatch/defaults/provider")!.querySelector("select") as HTMLSelectElement;
    expect(at(root, "/dispatch/defaults/provider")!.closest(".nx-set-panel")?.querySelector("h3")?.textContent).toBe("派发默认");
    await act(async () => { sel.value = "codex"; sel.dispatchEvent(new Event("change", { bubbles: true })); await sleep(20); });
    expect(draft.value.get("/dispatch/defaults/provider")).toMatchObject({ value: "codex" });
    expect(draft.value.get("/dispatch/defaults/model")).toMatchObject({ value: "gpt-5.6-sol" });
    expect(draft.value.get("/dispatch/defaults/effort")).toMatchObject({ value: "low" });
    const models = [...(at(root, "/dispatch/defaults/model")!.querySelectorAll("option"))].map((o) => (o as HTMLOptionElement).value);
    expect(models).toContain("gpt-5.6-sol");
    expect(models).not.toContain("opus");
    expect((at(root, "/dispatch/defaults/model")!.querySelector("select") as HTMLSelectElement).value).toBe("gpt-5.6-sol");
    // 思考深度直接展示真实档位标识，不含笼统的「跟随引擎默认」或中文别名
    const effortOpts = [...(at(root, "/dispatch/defaults/effort")!.querySelectorAll("option"))].map((o) => [(o as HTMLOptionElement).value, o.textContent]);
    expect(effortOpts).toEqual([["low", "low"], ["medium", "medium"], ["high", "high"], ["xhigh", "xhigh"], ["max", "max"], ["ultra", "ultra"]]);
    expect((at(root, "/dispatch/defaults/effort")!.querySelector("select") as HTMLSelectElement).value).toBe("low");
    // 审批预审引擎：服务端只认 codex，下拉只给这一项（不借末段 engine 的五选项）
    for (const d of root.querySelectorAll<HTMLDetailsElement>("details.nx-set-details")) d.open = true;
    await until(() => at(root, "/approval/precheck/engine")?.querySelector("select"));
    expect([...at(root, "/approval/precheck/engine")!.querySelectorAll("option")].map((o) => (o as HTMLOptionElement).value)).toEqual(["codex"]);
  } finally {
    discardDraft();
    render(null, root);
  }
});

test("主助手节的「用的模型」只读行：点了去模型节、定位高亮主助手模型", async () => {
  const { SettingsPage } = await import("./SettingsPage.tsx");
  const { navigate } = await import("../router.ts");
  await act(async () => { navigate({ item: "assistant", field: null }); await sleep(10); });
  const root = await mount(h(SettingsPage, {}));
  await until(() => root.querySelector(".nx-set-modelref button"));
  expect(root.querySelector(".nx-set-modelref")?.textContent).toContain(`用的模型：${CONF.assistant.model || "跟随默认"}`);
  expect(at(root, "/assistant/model")).toBeNull();   // 模型不在这里改
  await act(async () => { (root.querySelector(".nx-set-modelref button") as HTMLElement).click(); await sleep(0); });
  expect(root.querySelector("#nx-set-title")?.textContent).toBe("模型");
  await until(() => at(root, "/assistant/model")?.getAttribute("data-flash") === "true");
  expect(location.search).toBe("?tab=settings&item=models");
  render(null, root);
});

test("定位只一次：清空搜索框不把焦点抢回上次定位的那一项；同一项再跳一次又能高亮", async () => {
  const { SettingsPage } = await import("./SettingsPage.tsx");
  const { navigate } = await import("../router.ts");
  await act(async () => { navigate({ item: "models", field: null }); await sleep(10); });
  const root = await mount(h(SettingsPage, {}));
  await act(async () => { navigate({ field: "/llm/engine" }); await sleep(10); });
  await until(() => at(root, "/llm/engine")?.getAttribute("data-flash") === "true");
  const sel = at(root, "/llm/engine")!.querySelector("select");
  expect(document.activeElement).toBe(sel);
  const box = root.querySelector(".nx-set-search-in") as HTMLInputElement;
  box.focus();
  await act(async () => { box.value = "心跳"; box.dispatchEvent(new Event("input", { bubbles: true })); await sleep(20); });
  await act(async () => { box.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); await sleep(300); });
  expect(box.value).toBe("");
  expect(document.activeElement).toBe(box);
  // 等第一次高亮自己褪掉，再跳同一项：又是一次新定位
  await until(() => !at(root, "/llm/engine")?.getAttribute("data-flash"));
  await act(async () => { navigate({ field: "/llm/engine" }); await sleep(10); });
  await until(() => at(root, "/llm/engine")?.getAttribute("data-flash") === "true");
  render(null, root);
});

test("⌘K 搜「卡住」：设置项索引懒加载后能选到「启用卡住巡检」，Enter 去派发节并定位", async () => {
  const { Palette } = await import("../palette/Palette.tsx");
  const { paletteOpen } = await import("../palette/hotkey.ts");
  paletteOpen.value = true;
  const root = await mount(h(Palette, {}));
  const input = root.querySelector(".nx-pal-input") as HTMLInputElement;
  await act(async () => { input.value = "卡住"; input.dispatchEvent(new Event("input", { bubbles: true })); await sleep(10); });
  await until(() => [...root.querySelectorAll(".nx-pal-item")].some((x) => x.textContent?.includes("启用卡住巡检")));
  const items = [...root.querySelectorAll(".nx-pal-item")];
  const i = items.findIndex((x) => x.textContent?.includes("启用卡住巡检"));
  expect(items[i]!.getAttribute("data-group")).toBe("setting");
  expect(items[i]!.textContent).toContain("派发 · 卡住巡检");
  for (let k = 0; k < i; k++) await act(async () => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })); await sleep(2); });
  await act(async () => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); await sleep(10); });
  expect(location.search).toBe("?tab=settings&item=dispatch&field=%2Fwatchdog%2Fenabled");
  expect(paletteOpen.value).toBe(false);
  render(null, root);
  const { SettingsPage } = await import("./SettingsPage.tsx");
  const page = await mount(h(SettingsPage, {}));
  await until(() => at(page, "/watchdog/enabled")?.getAttribute("data-flash") === "true");
  render(null, page);
});

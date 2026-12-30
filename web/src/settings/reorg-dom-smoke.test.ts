// 设置页按「我想改什么」重排（2026-11-09）冒烟：17 节都画得出来，且每个可编辑字段都真的画在它归的那一节（data-field）；
// 模型节改派发默认引擎，模型 / 深度选项跟着变；功能节的「用的模型」只读行跳到模型节并定位高亮；?field= 定位（在「高级」里也展开）；
// 旧地址（item=engines / worktrees）转新节；⌘K 搜「评审」直达「跳过的段」；定位只一次（清空搜索不抢焦点），同一项再点能再高亮。schema 用 config.default.json 现场生成，同 findable-dom-smoke。
import { expect, test } from "bun:test";
import { buildSettingsSchema } from "../../../src/config/schema.ts";
import { useDomHarness } from "../../test/dom-harness.ts";

const CONF = await Bun.file(new URL("../../../config.default.json", import.meta.url)).json();
const SCHEMA = buildSettingsSchema(CONF);
const CATALOG = {
  claude: { label: "Claude Code", source: "cli-help", defaultModel: "sonnet", models: ["opus", "sonnet", "haiku", "codex/gpt-6.1-sol", "workbuddy/glm-5.4[1m]"], efforts: ["low", "medium", "high", "xhigh", "max"] },
  codex: { label: "Codex", source: "cli-models", defaultModel: "gpt-5.6-sol", models: [
    { slug: "gpt-5.6-sol", displayName: "GPT-5.6-Sol", efforts: ["low", "medium", "high", "xhigh", "max", "ultra"], defaultEffort: "low" },
    { slug: "gpt-5.6-luna", displayName: "GPT-5.6-Luna", efforts: ["low", "medium", "high"], defaultEffort: "medium" },
  ] },
  codebuddy: { label: "CodeBuddy", source: "cli-help", models: ["hy4std"], efforts: ["minimal", "low", "medium", "high", "xhigh", "max"] },
  agy: { label: "Antigravity", source: "cli-models", defaultModel: "gemini-4-carbon", models: ["gemini-4-carbon", "gemini-4-neon"], efforts: ["low", "medium", "high"], modelEfforts: { "gemini-4-carbon": ["low", "medium", "high"], "gemini-4-neon": ["low", "medium", "high"] }, modelInfo: { "gemini-4-carbon": { displayName: "Gemini 4 Carbon", defaultEffort: "medium" }, "gemini-4-neon": { displayName: "Gemini 4 Neon", defaultEffort: "high" } } },
  pi: { label: "pi", source: "disabled", models: [], efforts: ["off", "minimal", "low", "medium", "high", "xhigh", "max"] },
  enabled: { claude: true, codex: true, codebuddy: true, agy: true, pi: false },
};
const EMPTY_LIST_ROUTES = ["/api/schedules", "/api/approvals", "/api/decisions", "/api/routines/rules", "/api/skills/transactions", "/api/skills/requests", "/api/skins"];

const { h, render, act, mount, until, sleep, calls: requests } = useDomHarness({
  url: "http://127.0.0.1:4517/?tab=settings&item=engines&field=%2Fllm%2Fengine",
  fetch: ({ path }) => {
    if (path === "/api/turn-memory") return { receipts: [] };
    if (path === "/api/providers/catalog") return CATALOG;
    if (path === "/api/config/schema" || path === "/api/settings/schema") return SCHEMA;
    if (path === "/api/config/effective" || path === "/api/settings/effective") return { schemaVersion: 2, sourceDigest: "d", effective: CONF, override: {}, provenance: {} };
    if (path === "/api/settings/operations/current") return { operation: null };
    if (path === "/api/config/validate" || path === "/api/settings/validate") return { valid: true, issues: [], normalizedPatches: [] };
    if (path === "/api/logs") return { lines: [] };
    if (path === "/api/work/items") return { items: [] };
    if (path === "/api/skills") return { ok: true, managedRoot: "~/.ownward/skills", roots: { ownward: "~/.ownward/skills", claude: "~/.claude/skills", codex: "~/.codex/skills", agents: "~/.agents/skills" }, skills: [], scannedAt: "2026-11-09T00:00:00Z" };
    if (path === "/api/plugins") return { ok: true, pluginsRoot: "~/.ownward/plugins", plugins: [] };
    if (path === "/api/skills/registry") return { revision: "g", updatedAt: "2026-11-09T00:00:00Z", skills: [] };
    if (EMPTY_LIST_ROUTES.includes(path)) return [];
    return { ok: true };
  },
});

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
    // 后台 AI 按当前所选引擎（默认 claude）只露出对应那一个默认模型字段，其余三家的模型字段切换引擎后动态出现
    const inactiveLlmModels = new Set(["/llm/codexModel", "/llm/agyModel", "/llm/codebuddyModel"]);
    const want = fields
      .filter((f) => placeOf(f.pointer)?.[0] === s.id && !(s.id === "models" && inactiveLlmModels.has(f.pointer)))
      .map((f) => f.pointer);
    if (!want.length) continue;
    const shownNow = () => {
      for (const d of root.querySelectorAll<HTMLDetailsElement>(".nx-set-body details.nx-set-details")) d.open = true;
      return new Set([...root.querySelectorAll(".nx-set-body [data-field]")].flatMap((x) => x.getAttribute("data-field")!.split(" ")));
    };
    // 自选这类面板要等自己的接口回来才画出 data-field
    await until(() => want.every((p) => shownNow().has(p)));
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
    expect(at(root, "/dispatch/defaults/provider")!.closest(".nx-set-panel")?.querySelector("h3")?.textContent).toBe("派发兜底（未设活跃引擎时）");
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

test("模型节：活跃引擎可编辑、主助手按引擎联动、后台 AI 动态切换模型项、代理模型按 optgroup 分组、支持刷新目录", async () => {
  const { SettingsPage } = await import("./SettingsPage.tsx");
  const { draft, discardDraft } = await import("./control-store.ts");
  const { navigate } = await import("../router.ts");
  discardDraft();
  await act(async () => { navigate({ item: "models", field: null }); await sleep(10); });
  const root = await mount(h(SettingsPage, {}));
  try {
    await until(() => at(root, "/activeEngine/provider")?.querySelector("select"));
    // 顶部实时模型目录栏与刷新按钮
    const bar = root.querySelector('[data-catalog-bar="true"]');
    expect(bar?.textContent).toContain("Claude Code 5");
    expect(bar?.textContent).toContain("Codex 2");
    const refreshBtn = root.querySelector('[data-act="refresh-catalog"]') as HTMLButtonElement;
    await act(async () => { refreshBtn.click(); await sleep(20); });
    expect(requests.some((r) => r.url === "/api/providers/catalog?refresh=1")).toBe(true);

    // 0. 各引擎默认模型首屏可见，支持按实时目录下拉配置默认模型与思考深度，且切换模型时自动收敛不兼容深度
    expect(at(root, "/providers/codex/defaultModel")?.closest(".nx-set-panel")?.querySelector("h3")?.textContent).toBe("各引擎默认模型");
    const agyDefModel = at(root, "/providers/agy/defaultModel")!.querySelector("select") as HTMLSelectElement;
    const agyDefEffort = at(root, "/providers/agy/defaultEffort")!.querySelector("select") as HTMLSelectElement;
    await act(async () => { agyDefModel.value = "gemini-4-neon"; agyDefModel.dispatchEvent(new Event("change", { bubbles: true })); await sleep(15); });
    await act(async () => { agyDefEffort.value = "high"; agyDefEffort.dispatchEvent(new Event("change", { bubbles: true })); await sleep(15); });
    expect(draft.value.get("/providers/agy/defaultModel")).toMatchObject({ value: "gemini-4-neon" });
    expect(draft.value.get("/providers/agy/defaultEffort")).toMatchObject({ value: "high" });

    // 1. 当前活跃引擎改为可编辑联动下拉；切引擎时思考深度留空跟随引擎默认，顶部「派发实际」实时同步来源
    const activeProv = at(root, "/activeEngine/provider")!.querySelector("select") as HTMLSelectElement;
    expect((at(root, "/activeEngine/model")!.querySelector("select") as HTMLSelectElement).disabled).toBe(true);
    await act(async () => { activeProv.value = "agy"; activeProv.dispatchEvent(new Event("change", { bubbles: true })); await sleep(20); });
    expect(draft.value.get("/activeEngine/provider")).toMatchObject({ value: "agy" });
    expect(draft.value.get("/activeEngine/model")).toMatchObject({ value: "gemini-4-carbon" });
    expect(draft.value.get("/activeEngine/effort")).toBeUndefined();
    const effBar = root.querySelector('[data-dispatch-effective="true"]');
    expect(effBar?.textContent).toContain("派发实际");
    expect(effBar?.textContent).toContain("Antigravity · Gemini 4 Carbon · medium");
    expect(effBar?.textContent).toContain("来自当前活跃引擎，深度跟随引擎默认");
    const activeEff = at(root, "/activeEngine/effort")!.querySelector("select") as HTMLSelectElement;
    expect(activeEff.querySelector('option[value=""]')?.textContent).toContain("跟随引擎默认");
    await act(async () => { activeEff.value = "high"; activeEff.dispatchEvent(new Event("change", { bubbles: true })); await sleep(20); });
    expect(root.querySelector('[data-dispatch-effective="true"]')?.textContent).toContain("Antigravity · Gemini 4 Carbon · high（来自当前活跃引擎）");

    // 2. 主助手：默认跟随活跃引擎（模型禁用）；排除 pi；选 claude 后解锁并按前缀展示 <optgroup>
    const asProv = at(root, "/assistant/provider")!.querySelector("select") as HTMLSelectElement;
    const asProvValues = [...asProv.querySelectorAll("option")].map((o) => (o as HTMLOptionElement).value);
    expect(asProvValues).not.toContain("pi");
    expect((at(root, "/assistant/model")!.querySelector("select") as HTMLSelectElement).disabled).toBe(true);
    await act(async () => { asProv.value = "claude"; asProv.dispatchEvent(new Event("change", { bubbles: true })); await sleep(20); });
    const asModelSel = at(root, "/assistant/model")!.querySelector("select") as HTMLSelectElement;
    expect(asModelSel.disabled).toBe(false);
    expect([...asModelSel.querySelectorAll("optgroup")].map((g) => g.getAttribute("label"))).toEqual(["codex", "workbuddy"]);

    // 3. 后台 AI：动态单模型项，且切引擎后自动清空不兼容的 roleMatchModel
    for (const d of root.querySelectorAll<HTMLDetailsElement>("details.nx-set-details")) d.open = true;
    await until(() => at(root, "/llm/engine")?.querySelector("select"));
    expect(at(root, "/llm/claudeModel")?.querySelector("select")).toBeTruthy();
    expect(at(root, "/llm/codexModel")).toBeNull();
    expect(at(root, "/llm/agyModel")).toBeNull();
    const llmEng = at(root, "/llm/engine")!.querySelector("select") as HTMLSelectElement;
    expect([...llmEng.querySelectorAll("option")].map((o) => (o as HTMLOptionElement).value)).toEqual(["claude", "codex", "agy", "codebuddy"]);
    await act(async () => { llmEng.value = "codex"; llmEng.dispatchEvent(new Event("change", { bubbles: true })); await sleep(20); });
    expect(at(root, "/llm/codexModel")?.querySelector("select")).toBeTruthy();
    expect(at(root, "/llm/claudeModel")).toBeNull();
    expect(draft.value.get("/llm/roleMatchModel")).toMatchObject({ value: "" });
    const roleMatchOpts = [...at(root, "/llm/roleMatchModel")!.querySelectorAll("option")].map((o) => (o as HTMLOptionElement).value);
    expect(roleMatchOpts).toEqual(["", "gpt-5.6-sol", "gpt-5.6-luna"]);
  } finally {
    discardDraft();
    render(null, root);
  }
});

test("主助手节的「用的模型」只读行：点了去模型节、定位高亮主助手引擎", async () => {
  const { SettingsPage } = await import("./SettingsPage.tsx");
  const { navigate } = await import("../router.ts");
  await act(async () => { navigate({ item: "assistant", field: null }); await sleep(10); });
  const root = await mount(h(SettingsPage, {}));
  await until(() => root.querySelector(".nx-set-modelref button"));
  expect(root.querySelector(".nx-set-modelref")?.textContent).toContain("用的模型：引擎 跟随默认 · 模型 跟随默认");
  expect(at(root, "/assistant/model")).toBeNull();   // 模型不在这里改
  await act(async () => { (root.querySelector(".nx-set-modelref button") as HTMLElement).click(); await sleep(0); });
  expect(root.querySelector("#nx-set-title")?.textContent).toBe("模型");
  await until(() => at(root, "/assistant/provider")?.getAttribute("data-flash") === "true");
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

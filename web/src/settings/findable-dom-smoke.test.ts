// 设置项找得到（2026-11-09「编码流水线我没找到设置的地方」）：新分节「编码流水线」渲染出跳过评审等勾选框；
// 导航顶上的搜索框搜「评审」能把 /pipeline/coding/skip 找出来、就地勾选进草稿；搜不到给空态，Esc 清空回到原分节。
// 2026-11-09 重排后：组头点了带 field= 跳过去定位第一个命中；分节自己画控件的（审批策略）给定位链接。
// schema 用 config.default.json 现场生成（同 daemon 的 GET /api/settings/schema），不连生产端口。装法照同目录 dom-smoke.test.ts。
import { afterAll, beforeAll, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { buildSettingsSchema } from "../../../src/config/schema.ts";

const win = new Window({ url: "http://127.0.0.1:4517/?tab=settings&item=pipeline" });
const g = globalThis as any;
const KEYS = ["window", "document", "navigator", "location", "history", "localStorage", "sessionStorage", "HTMLElement", "HTMLTextAreaElement", "HTMLInputElement", "HTMLSelectElement", "HTMLDialogElement",
  "Element", "Node", "Text", "Event", "KeyboardEvent", "MouseEvent", "CustomEvent", "matchMedia", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "addEventListener", "removeEventListener", "dispatchEvent", "DocumentFragment", "SVGElement", "Image"];
const saved: Record<string, unknown> = {};
let h: any, render: any, act: any;
const CONF = await Bun.file(new URL("../../../config.default.json", import.meta.url)).json();
const SCHEMA = buildSettingsSchema(CONF);
const reply = (url: string): unknown => {
  if (url === "/api/settings/schema") return SCHEMA;
  if (url === "/api/settings/effective") return { schemaVersion: 2, sourceDigest: "d", effective: CONF, override: {}, provenance: {} };
  if (url === "/api/settings/operations/current") return { operation: null };
  if (url === "/api/settings/validate") return { valid: true, issues: [], normalizedPatches: [] };
  return { ok: true };
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeAll(async () => {
  for (const k of KEYS) { saved[k] = g[k]; const v = (win as any)[k]; g[k] = typeof v === "function" && /^[a-z]/.test(k) ? v.bind(win) : v; }
  saved.fetch = g.fetch;
  g.fetch = async (url: string) => new Response(JSON.stringify(reply(String(url).split("?")[0]!)), { status: 200 });
  ({ h, render } = await import("preact"));
  ({ act } = await import("preact/test-utils"));
  // 整目录合跑时 router.ts 可能是上一个文件加载的：按这个文件的 location 重来一遍
  (await import("../router.ts")).resetRouteForTests();
});
afterAll(() => { for (const k of Object.keys(saved)) g[k] = saved[k]; win.close(); });

const until = async (pred: () => unknown) => { for (let i = 0; i < 150 && !pred(); i++) await act(async () => { await sleep(20); }); expect(!!pred()).toBe(true); };
const mount = async (node: unknown) => { const root = document.createElement("div"); document.body.appendChild(root); await act(() => render(node, root)); return root; };
const field = (root: Element, ptr: string) => [...root.querySelectorAll(".nx-set-field")].find((x) => x.querySelector(".nx-set-ptr")?.textContent === ptr) as HTMLElement | undefined;
const box = (root: Element, label: string) => [...root.querySelectorAll(".nx-set-multi label")].find((l) => l.textContent === label)?.querySelector("input") as HTMLInputElement | undefined;
const search = async (root: Element, v: string) => {
  const i = root.querySelector(".nx-set-search-in") as HTMLInputElement;
  await act(async () => { i.value = v; i.dispatchEvent(new Event("input", { bubbles: true })); await sleep(10); });
  return i;
};

test("「编码流水线」分节：跳过评审等三个勾选框在第一块，项目命令在第二块，其余收进「高级」", async () => {
  const { SettingsPage } = await import("./SettingsPage.tsx");
  const root = await mount(h(SettingsPage, {}));
  await until(() => box(root, "跳过评审"));
  expect(root.querySelector("#nx-set-title")?.textContent).toBe("编码流水线");
  const [checks, projects] = [...root.querySelectorAll(".nx-set-panel")] as HTMLElement[];
  expect(checks!.querySelector("h3")?.textContent).toBe("做哪些检查");
  expect([...checks!.querySelectorAll(".nx-set-multi label")].map((l) => l.textContent)).toEqual(["跳过方案", "跳过方案评审", "跳过评审"]);
  expect(checks!.textContent).toContain("代码不经评审就交付");
  expect(projects!.querySelector(".nx-set-ptr")?.textContent).toBe("/pipeline/coding/projects");
  const adv = root.querySelector(".nx-set-details") as HTMLElement;
  expect(adv.querySelector("summary")?.textContent).toContain("高级");
  expect(field(adv, "/pipeline/coding/integrationBranch")).toBeTruthy();
  expect(field(adv, "/pipeline/coding/skip")).toBeUndefined();
  render(null, root);
});

test("搜「评审」：跨分节找出 /pipeline/coding/skip，按分节分组，就地勾选进草稿；组头点了跳到那一节", async () => {
  const { SettingsPage } = await import("./SettingsPage.tsx");
  const { draft, discardDraft } = await import("./control-store.ts");
  const { navigate } = await import("../router.ts");
  discardDraft();
  navigate({ tab: "settings", item: "general" });
  const root = await mount(h(SettingsPage, {}));
  await until(() => root.querySelector(".nx-set-search-in"));
  await search(root, "评审");
  await until(() => root.querySelector('.nx-set-hit[data-section="pipeline"] .nx-set-field'));
  expect(root.querySelector("#nx-set-title")?.textContent).toBe("搜索结果");
  const grp = root.querySelector('.nx-set-hit[data-section="pipeline"]') as HTMLElement;
  expect(grp.querySelector(".nx-set-hit-go")?.textContent).toContain("编码流水线");
  expect(field(grp, "/pipeline/coding/skip")).toBeTruthy();
  const cb = box(grp, "跳过评审")!;
  await act(async () => { cb.checked = true; cb.dispatchEvent(new Event("change", { bubbles: true })); await sleep(10); });
  expect(draft.value.get("/pipeline/coding/skip")).toEqual({ op: "set", path: "/pipeline/coding/skip", value: ["review"] });
  await act(async () => { (grp.querySelector(".nx-set-hit-go") as HTMLElement).click(); await sleep(20); });
  expect(root.querySelector("#nx-set-title")?.textContent).toBe("编码流水线");
  // 带 field 跳过去定位第一个命中（在「高级」里：定位时展开它）；定位完 field 从地址里摘掉
  await until(() => root.querySelector('[data-field="/pipeline/coding/maxReviewRounds"][data-flash="true"]'));
  expect((root.querySelector(".nx-set-details") as HTMLDetailsElement).open).toBe(true);
  expect(location.search).toBe("?tab=settings&item=pipeline");
  expect((root.querySelector(".nx-set-search-in") as HTMLInputElement).value).toBe("");
  discardDraft();
  render(null, root);
});

test("搜不到：写「没有匹配的设置项」；Esc 清空回到原分节；命中分节名（审批）给跳转入口", async () => {
  const { SettingsPage } = await import("./SettingsPage.tsx");
  const { navigate } = await import("../router.ts");
  navigate({ tab: "settings", item: "usage" });
  const root = await mount(h(SettingsPage, {}));
  await until(() => root.querySelector(".nx-set-search-in"));
  const i = await search(root, "zzzz没有这一项");
  await until(() => root.querySelector('.nx-state[data-state="empty"]'));
  expect(root.querySelector('.nx-state[data-state="empty"]')?.textContent).toBe("没有匹配的设置项");
  await act(async () => { i.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); await sleep(10); });
  expect(i.value).toBe("");
  expect(root.querySelector("#nx-set-title")?.textContent).toBe("用量");
  await search(root, "usage");
  await until(() => root.querySelector('.nx-set-hit[data-section="usage"]'));
  expect(root.querySelector('.nx-set-hit[data-section="usage"]')?.getAttribute("data-only-name")).toBe("true");
  // 审批策略由「审批」节自己画：搜得到，给定位链接（不就地改）
  await search(root, "高危命令");
  await until(() => root.querySelector('.nx-set-hit[data-section="approvals"] .nx-set-hit-jump'));
  const jump = root.querySelector('.nx-set-hit[data-section="approvals"] .nx-set-hit-jump') as HTMLElement;
  expect(jump.textContent).toContain("高危命令档位");
  await act(async () => { jump.click(); await sleep(20); });
  expect(root.querySelector("#nx-set-title")?.textContent).toBe("审批");
  await until(() => root.querySelector('.nx-set-policy-row[data-field~="/approval/highRisk"][data-flash="true"]'));
  expect(location.search).toBe("?tab=settings&item=approvals");
  render(null, root);
});

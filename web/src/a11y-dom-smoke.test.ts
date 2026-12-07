// W5 无障碍冒烟（happy-dom）：? 打开快捷键表、Esc 关掉后焦点回到原来的按钮；Tab 在弹层里循环；
// j / k 在列表行之间挪焦点；a 只在审批卡聚焦时点「允许」；g s 切到设置；「…」菜单打开即聚焦第一项、Esc 回到按钮；
// W6（DESIGN §8）：1–6 切 tab、↑↓ 只在列表里、Space 带着行 id 去 peek 钩子（按钮上不触发）、⌘G / ⌘1 走分组 / 列表抽屉钩子
import { afterAll, beforeAll, expect, test } from "bun:test";
import { Window } from "happy-dom";

const win = new Window({ url: "http://127.0.0.1:4517/?tab=work" });
const g = globalThis as any;
const KEYS = ["window", "document", "navigator", "location", "history", "localStorage", "sessionStorage", "HTMLElement", "HTMLButtonElement", "HTMLInputElement", "Element", "Node", "Text", "Event", "KeyboardEvent", "MouseEvent",
  "CustomEvent", "MutationObserver", "matchMedia", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "addEventListener", "removeEventListener", "dispatchEvent", "DocumentFragment", "SVGElement"];
const saved: Record<string, unknown> = {};
let h: any, render: any, act: any;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
beforeAll(async () => {
  for (const k of KEYS) { saved[k] = g[k]; const v = (win as any)[k]; g[k] = typeof v === "function" && /^[a-z]/.test(k) ? v.bind(win) : v; }
  saved.fetch = g.fetch;
  g.fetch = async () => new Response(JSON.stringify({ ok: true }), { status: 200 });
  ({ h, render } = await import("preact"));
  ({ act } = await import("preact/test-utils"));
  (await import("./router.ts")).resetRouteForTests();
  const { bindA11y } = await import("./a11y.ts");
  const { bindShortcuts } = await import("./shortcuts.ts");
  const { navigate } = await import("./router.ts");
  bindA11y(document);
  bindShortcuts({ go: (tab) => navigate({ tab }), back: () => false, openNew: () => {}, openSearch: () => {},
    peek: (id) => { peeks.push(id); }, toggleGroup: () => { groups++; }, toggleList: () => { lists++; } }, document);
});
const peeks: (string | undefined)[] = [];
let groups = 0, lists = 0;
afterAll(() => { for (const k of Object.keys(saved)) g[k] = saved[k]; win.close(); });
const key = async (k: string, target: EventTarget = document.activeElement || document.body, o: Record<string, unknown> = {}) => {
  await act(async () => { target.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...o })); await sleep(5); });
};

test("? 打开快捷键表；Tab 在表里循环；Esc 关掉后焦点回到触发前的按钮", async () => {
  const { ShortcutsDialog } = await import("./ShortcutsDialog.tsx");
  const root = document.createElement("div"); document.body.appendChild(root);
  await act(() => render(h("div", {}, h("button", { id: "trigger", type: "button" }, "触发"), h(ShortcutsDialog, {})), root));
  const trigger = document.getElementById("trigger")!;
  trigger.focus();
  await key("?");
  await act(async () => { await sleep(20); });
  const dlg = document.querySelector('[role="dialog"][aria-modal="true"]')!;
  expect(dlg).not.toBeNull();
  expect(dlg.textContent).toContain("去「设置」");
  expect(dlg.textContent).toContain("批准坞里的请求");
  expect(dlg.textContent).toContain("坞里");                        // 坞里 Enter / Esc 两行
  expect(dlg.contains(document.activeElement)).toBe(true);       // 焦点进了表（落在容器本身，不给关闭键套粗蓝框）
  expect(document.activeElement).toBe(dlg);
  await key("Tab");
  expect(dlg.contains(document.activeElement)).toBe(true);       // 只有一个可聚焦元素：Tab 还在里面
  await key("j");                                                // 弹层开着：列表快捷键不动
  await key("Escape");
  await act(async () => { await sleep(20); });
  expect(document.querySelector('[aria-modal="true"]')).toBeNull();
  expect(document.activeElement?.id).toBe("trigger");
  // 原生 <dialog open> 打开时同样屏蔽页面单键快捷键
  const nativeDlg = document.createElement("dialog");
  nativeDlg.setAttribute("open", "");
  root.appendChild(nativeDlg);
  trigger.focus();
  await key("2");
  expect(location.search).toBe("?tab=work");
  nativeDlg.remove();
  render(null, root);
});

test("j / k 在行之间挪焦点；输入框里按 j 不动", async () => {
  const root = document.createElement("div"); document.body.appendChild(root);
  await act(() => render(h("div", {}, h("input", { id: "q", type: "search" }), ...["r1", "r2", "r3"].map((id) => h("div", { id, class: "nx-row", tabIndex: 0 }, id))), root));
  document.body.focus();
  await key("j", document.body);
  expect(document.activeElement?.id).toBe("r1");
  await key("j"); await key("j"); await key("j");
  expect(document.activeElement?.id).toBe("r3");                 // 到底停住
  await key("k");
  expect(document.activeElement?.id).toBe("r2");
  (document.getElementById("q") as HTMLInputElement).focus();
  await key("j");
  expect(document.activeElement?.id).toBe("q");
  await key("/", document.body);
  render(null, root);
});

test("a 只在请求坞（.nx-dock）聚焦时点「允许」；g s 去设置", async () => {
  const root = document.createElement("div"); document.body.appendChild(root);
  let allowed = 0;
  await act(() => render(h("div", {}, h("button", { id: "out", type: "button" }, "外面"),
    h("div", { class: "nx-dock", tabIndex: 0, id: "card" }, h("button", { type: "button", class: "nx-btn", "data-act": "allow", onClick: () => { allowed++; } }, "允许一次"), h("button", { type: "button", class: "nx-btn", "data-act": "deny" }, "拒绝"))), root));
  document.getElementById("out")!.focus();
  await key("a");
  expect(allowed).toBe(0);
  document.getElementById("card")!.focus();
  await key("a");
  expect(allowed).toBe(1);
  document.getElementById("out")!.focus();
  await key("g"); await key("s");
  expect(location.search).toBe("?tab=settings");
  render(null, root);
});

test("「…」菜单：打开即聚焦第一项，↓ 走到下一项，Esc 关掉回到「…」按钮", async () => {
  const { MoreMenu } = await import("./MoreMenu.tsx");
  const root = document.createElement("div"); document.body.appendChild(root);
  await act(() => render(h(MoreMenu, { entries: [{ key: "x", label: "第一项", run: async () => ({ ok: true }) }, { key: "y", label: "第二项", run: async () => ({ ok: true }) }] }), root));
  const btn = root.querySelector(".nx-more-btn") as HTMLElement;
  btn.focus();
  await act(async () => { btn.click(); await sleep(10); });
  expect(btn.getAttribute("aria-expanded")).toBe("true");
  expect(document.activeElement?.textContent).toBe("第一项");
  await key("ArrowDown");
  expect(document.activeElement?.textContent).toBe("第二项");
  await key("Escape");
  await act(async () => { await sleep(10); });
  expect(root.querySelector('[role="menu"]')).toBeNull();
  expect(document.activeElement).toBe(btn);
  render(null, root);
});

test("1–6 切 tab；↓ ↑ 只在焦点已在列表里时挪行；Space 带行 id 去 peek 钩子、按钮上不触发；⌘G / ⌘1 走分组 / 列表抽屉钩子", async () => {
  const root = document.createElement("div"); document.body.appendChild(root);
  await act(() => render(h("div", {}, h("button", { id: "btn", type: "button" }, "外面"),
    h("div", { class: "nx-list" }, ...["r1", "r2", "r3"].map((id) => h("div", { id, class: "nx-row", tabIndex: 0, role: "button", "data-id": id }, id)))), root));
  document.body.focus();
  await key("2", document.body);
  expect(location.search).toBe("?tab=today");
  await key("1", document.body);
  expect(location.search).toBe("?tab=work");
  await key("ArrowDown", document.body);
  expect(document.activeElement).toBe(document.body);                 // 焦点不在列表里：↓ 不抢
  document.getElementById("r1")!.focus();
  await key("ArrowDown");
  expect(document.activeElement?.id).toBe("r2");
  await key("ArrowUp");
  expect(document.activeElement?.id).toBe("r1");
  peeks.length = 0;
  await key(" ");
  expect(peeks).toEqual(["r1"]);
  document.getElementById("btn")!.focus();
  await key(" ");
  expect(peeks).toEqual(["r1"]);                                        // 按钮上的 Space 是它自己的点击
  document.body.focus();
  await key(" ", document.body);
  expect(peeks).toEqual(["r1", undefined]);                             // 没有焦点行：调用方退回选中的那件事
  await key("g", document.body, { metaKey: true });
  expect(groups).toBe(1);
  await key("1", document.body, { ctrlKey: true });
  expect(lists).toBe(1);
  expect(location.search).toBe("?tab=work");                            // ⌘1 不是切 tab
  render(null, root);
});

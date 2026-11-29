// 评审 M4：拆出去的 chunk 载失败（daemon 升级后旧 chunk 被删）时只给「重新载入页面」——失败的动态 import 被浏览器缓存，
// 再调一次 import() 拿到的是同一个失败，「重试」按钮永远不会好。
import { afterAll, beforeAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { Window } from "happy-dom";

const win = new Window({ url: "http://127.0.0.1:4517/next/?tab=sources" });
const g = globalThis as any;
const KEYS = ["window", "document", "navigator", "location", "history", "localStorage", "HTMLElement", "Element", "Node", "Text", "Event", "MouseEvent", "KeyboardEvent", "addEventListener", "removeEventListener", "DocumentFragment", "SVGElement"];
const saved: Record<string, unknown> = {};
let h: any, render: any, act: any;
beforeAll(async () => {
  for (const k of KEYS) { saved[k] = g[k]; const v = (win as any)[k]; g[k] = typeof v === "function" && /^[a-z]/.test(k) ? v.bind(win) : v; }
  ({ h, render } = await import("preact"));
  ({ act } = await import("preact/test-utils"));
  // 整目录合跑时 router.ts 是上一个文件加载的：按这个文件的 location 重来一遍（评审 L1）
  (await import("./router.ts")).resetRouteForTests();
});
afterAll(() => { for (const k of Object.keys(saved)) g[k] = saved[k]; win.close(); });

test("评审 M4：lazyPage 载失败 → 摆原因 + 「重新载入页面」（调 location.reload），没有「重试」", async () => {
  const { lazyPage, chunkReload } = await import("./lazy.tsx");
  let tries = 0, reloads = 0;
  chunkReload.run = () => { reloads++; };
  const Page = lazyPage(() => { tries++; return Promise.reject(new TypeError("Failed to fetch dynamically imported module: /next/chunk-old.js")); });
  const root = document.createElement("div"); document.body.appendChild(root);
  await act(async () => { render(h(Page, {}), root); await new Promise((r) => setTimeout(r, 20)); });
  await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
  expect(root.querySelector('.nx-state[data-state="error"]')?.textContent).toContain("chunk-old.js");
  expect(root.textContent).not.toContain("重试");
  await act(() => (root.querySelector('[data-act="reload"]') as HTMLElement).click());
  expect(reloads).toBe(1);
  expect(tries).toBe(1);   // 不再自己重打那个注定失败的 import()
  render(null, root);
});

test("评审 M4：pane.tsx / pages.tsx / relay-entry.tsx 的载失败都走 ChunkFailed，不再摆「重试」", () => {
  for (const f of ["new/pane.tsx", "pages.tsx", "new/relay-entry.tsx", "lazy.tsx"]) {
    const src = readFileSync(`${import.meta.dir}/${f}`, "utf8");
    expect(src.includes('t("重试")')).toBe(false);
    if (f !== "lazy.tsx") expect(src.includes("<ChunkFailed")).toBe(true);
  }
});

// W8 评审：弹层（＋ 新建、快捷键表）按需 chunk 之后，载入中 / 载失败都要是一个关得掉的真弹层——
// 载入中什么都不画时 Esc 会漏到页面级「返回」、a/d 会批准 / 拒绝坞卡；失败框只有「重新载入页面」时键盘用户出不去
test("lazyPage dialog：载入中 → 弹层 + 载入态（aria-modal），Esc 取消；chunk 到了再挂就是组件本身、拿到焦点", async () => {
  const { lazyPage } = await import("./lazy.tsx");
  const { useEffect, useRef } = await import("preact/hooks");
  let resolve!: (c: any) => void, closed = 0;
  function Real() { const b = useRef<HTMLButtonElement>(null); useEffect(() => { b.current?.focus(); }, []); return h("div", { role: "dialog", "aria-modal": "true", class: "real" }, h("button", { ref: b, id: "real-btn" }, "x")); }
  const D = lazyPage(() => new Promise((r) => { resolve = r; }), { quiet: true, dialog: () => { closed++; } });
  const root = document.createElement("div"); document.body.appendChild(root);
  await act(async () => { render(h(D, {}), root); await new Promise((r) => setTimeout(r, 10)); });
  expect(root.querySelector('.nx-overlay [aria-modal="true"] .nx-state[data-state="loading"]')).not.toBeNull();
  const esc = new (window as any).KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  await act(() => { window.dispatchEvent(esc); });
  expect(closed).toBe(1);
  expect(esc.defaultPrevented).toBe(true);   // 页面级快捷键（shortcuts.ts 先看 defaultPrevented）不会再把它当「返回」
  await act(async () => { resolve(Real); await new Promise((r) => setTimeout(r, 10)); });
  expect(root.querySelector(".real")).not.toBeNull();
  expect(root.querySelector(".nx-state")).toBeNull();
  expect(document.activeElement?.id).toBe("real-btn");
  render(null, root);
});

test("lazyPage dialog：载失败 → 弹层摆原因 + 「重新载入页面」+「关闭」；Esc、点框外、关闭都调 close", async () => {
  const { lazyPage } = await import("./lazy.tsx");
  let closed = 0;
  const D = lazyPage(() => Promise.reject(new TypeError("Failed to fetch dynamically imported module: /chunk-gone.js")), { quiet: true, dialog: () => { closed++; } });
  const root = document.createElement("div"); document.body.appendChild(root);
  await act(async () => { render(h(D, {}), root); await new Promise((r) => setTimeout(r, 20)); });
  await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
  expect(root.querySelector('[aria-modal="true"] .nx-state[data-state="error"]')?.textContent).toContain("chunk-gone.js");
  expect(root.querySelector('[data-act="reload"]')).not.toBeNull();
  await act(() => { window.dispatchEvent(new (window as any).KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
  expect(closed).toBe(1);
  await act(() => (root.querySelector(".nx-overlay") as HTMLElement).click());
  expect(closed).toBe(2);
  await act(() => (root.querySelector('[data-act="close"]') as HTMLElement).click());
  expect(closed).toBe(3);
  render(null, root);
});

test("toastImportError：旧 chunk 404 时转为友好升级提示并挂上「重新载入页面」动作按钮", async () => {
  const { chunkReload, isChunkLoadError, toastImportError } = await import("./lazy.tsx");
  const { toastNow } = await import("./state/toast.ts");
  let reloads = 0;
  chunkReload.run = () => { reloads++; };
  const err = new TypeError("Failed to fetch dynamically imported module: http://127.0.0.1:4517/chunk-xjnexgxw.js");
  expect(isChunkLoadError(err)).toBe(true);
  toastImportError("分享没载进来：{0}", err);
  expect(toastNow.value?.tone).toBe("bad");
  expect(toastNow.value?.text).not.toContain("chunk-xjnexgxw.js");
  expect(toastNow.value?.text).toContain("Ownward 刚升级过");
  expect(toastNow.value?.action?.label).toBe("重新载入页面");
  toastNow.value?.action?.run();
  expect(reloads).toBe(1);
  toastNow.value = null;
});

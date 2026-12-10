// W8-F2 冒烟（happy-dom）：对话主区一律从最新消息开始（work/follow.tsx useFollow）；上翻后新消息不拽回；滚离底部超过一屏出「↓ 最新」，
// 点了回底并恢复跟随；End / Home（shortcuts.ts）经 data-follow 的 nx-jump 事件跳到最新 / 回开头；换一段对话（resetKey 变）重新贴底。
// happy-dom 不排版：.nx-main 的 scrollHeight / clientHeight / scrollTop 这里自己 stub（scrollTop 按真浏览器夹在 [0, scrollHeight - clientHeight]）。
// 往 globalThis 装整套 DOM：verify.sh 按 *dom-smoke.test.ts 单独一个 bun 进程跑。
// 要在 web/ 下跑（cd web && bun test src/work/follow-dom-smoke.test.ts）：吃 web/tsconfig 的 jsxImportSource=preact，从仓库根跑会报找不到 react/jsx-dev-runtime。
import { afterAll, beforeAll, expect, test } from "bun:test";
import { Window } from "happy-dom";

const win = new Window({ url: "http://127.0.0.1:4517/?tab=work" });
const g = globalThis as any;
const KEYS = ["window", "document", "navigator", "location", "history", "localStorage", "sessionStorage", "HTMLElement", "HTMLTextAreaElement", "HTMLInputElement",
  "Element", "Node", "Text", "Event", "KeyboardEvent", "MouseEvent", "CustomEvent", "matchMedia", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "addEventListener", "removeEventListener", "dispatchEvent", "DocumentFragment", "SVGElement"];
const saved: Record<string, unknown> = {};
let h: any, render: any, act: any, useFollow: any, JumpLatest: any, replyAnchor: any;

/** 每个 .nx-main 的排版量：内容高 sh、可视高 ch、滚动位置 top */
const box = new WeakMap<object, { sh: number; ch: number; top: number }>();
const metrics = (el: HTMLElement) => { let m = box.get(el); if (!m) box.set(el, (m = { sh: 3000, ch: 500, top: 0 })); return m; };
const isMain = (el: any) => el?.classList?.contains("nx-main");

beforeAll(async () => {
  for (const k of KEYS) { saved[k] = g[k]; const v = (win as any)[k]; g[k] = typeof v === "function" && /^[a-z]/.test(k) ? v.bind(win) : v; }
  const P = (win as any).HTMLElement.prototype, E = (win as any).Element.prototype;
  const orig = { sh: Object.getOwnPropertyDescriptor(E, "scrollHeight")!, top: Object.getOwnPropertyDescriptor(E, "scrollTop")!, ch: Object.getOwnPropertyDescriptor(P, "clientHeight")! };
  Object.defineProperty(P, "scrollHeight", { configurable: true, get(this: HTMLElement) { return isMain(this) ? metrics(this).sh : orig.sh.get!.call(this); } });
  Object.defineProperty(P, "clientHeight", { configurable: true, get(this: HTMLElement) { return isMain(this) ? metrics(this).ch : orig.ch.get!.call(this); } });
  Object.defineProperty(P, "scrollTop", { configurable: true,
    get(this: HTMLElement) { return isMain(this) ? metrics(this).top : orig.top.get!.call(this); },
    set(this: HTMLElement, v: number) { if (!isMain(this)) return orig.top.set!.call(this, v); const m = metrics(this); m.top = Math.max(0, Math.min(m.sh - m.ch, v)); } });
  ({ h, render } = await import("preact"));
  ({ act } = await import("preact/test-utils"));
  ({ useFollow, JumpLatest, replyAnchor } = await import("./follow.tsx"));
});
afterAll(() => { for (const k of Object.keys(saved)) g[k] = saved[k]; win.close(); });

const flush = () => new Promise((r) => setTimeout(r, 20));
const mount = () => { const root = document.createElement("div"); document.body.appendChild(root); return root; };

/** 最小对话视图：n 条消息、resetKey 换段；和四个真视图一样把 ref / onScroll / data-follow / JumpLatest 挂上 */
function View({ n, k }: { n: number; k: string }) {
  const f = useFollow(n, k);
  return h("div", { class: "nx-chat nx-main", ref: f.ref, onScroll: f.onScroll, "data-follow": "" },
    h("div", { class: "nx-main-col" }, Array.from({ length: n }, (_, i) => h("p", { key: i }, `m${i}`))), h(JumpLatest, { f }));
}
async function show(root: HTMLElement, n: number, k = "a") { await act(async () => { render(h(View, { n, k }), root); await flush(); }); }
/** 人滚动：改 scrollTop 再发 scroll（真浏览器会自己发） */
async function scrollTo(el: HTMLElement, top: number) { await act(async () => { el.scrollTop = top; el.dispatchEvent(new Event("scroll")); await flush(); }); }
const main = (root: HTMLElement) => root.querySelector(".nx-main") as HTMLElement;
const bottom = (el: HTMLElement) => metrics(el).sh - metrics(el).ch;

test("初次打开：scrollTop 在底部（最新消息），不出「↓ 最新」", async () => {
  const root = mount();
  await show(root, 10);
  const el = main(root);
  expect(el.scrollTop).toBe(bottom(el));
  expect(root.querySelector(".nx-jump")).toBeNull();
  render(null, root);
});

test("上翻后新消息进来不拽回；离底超过一屏出「↓ 最新」，点了回底并恢复跟随", async () => {
  const root = mount();
  await show(root, 10);
  const el = main(root);
  await scrollTo(el, 300);   // 离底 2200 > 一屏 500
  expect(root.querySelector(".nx-jump")?.textContent).toContain("最新");
  metrics(el).sh = 3600;
  await show(root, 11);   // 新消息
  expect(el.scrollTop).toBe(300);   // 不拽回
  await act(async () => { (root.querySelector(".nx-jump") as HTMLElement).click(); await flush(); });
  expect(el.scrollTop).toBe(bottom(el));
  expect(root.querySelector(".nx-jump")).toBeNull();
  metrics(el).sh = 4000;
  await show(root, 12);   // 恢复跟随：再来新消息贴底
  expect(el.scrollTop).toBe(bottom(el));
  render(null, root);
});

test("只上翻一点（不到一屏）不出按钮，但也不再跟随", async () => {
  const root = mount();
  await show(root, 10);
  const el = main(root);
  await scrollTo(el, bottom(el) - 200);
  expect(root.querySelector(".nx-jump")).toBeNull();
  metrics(el).sh = 3400;
  await show(root, 11);
  expect(el.scrollTop).toBe(2300);
  render(null, root);
});

test("换一段对话（resetKey 变）：重新贴底并跟随", async () => {
  const root = mount();
  await show(root, 10, "a");
  const el = main(root);
  await scrollTo(el, 0);
  await show(root, 10, "b");
  expect(el.scrollTop).toBe(bottom(el));
  render(null, root);
});

test("End / Home 快捷键：焦点不在输入框时跳到最新 / 回开头；输入框里不抢", async () => {
  const { bindShortcuts } = await import("../shortcuts.ts");
  bindShortcuts({ go: () => {}, back: () => false, openNew: () => {}, openSearch: () => {} });
  const root = mount();
  await show(root, 10);
  const el = main(root);
  const press = async (key: string) => { await act(async () => { document.body.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })); await flush(); }); };
  (document.activeElement as HTMLElement | null)?.blur?.();
  await press("Home");
  expect(el.scrollTop).toBe(0);
  expect(root.querySelector(".nx-jump")).not.toBeNull();
  await press("End");
  expect(el.scrollTop).toBe(bottom(el));
  expect(root.querySelector(".nx-jump")).toBeNull();
  // 焦点在左侧列表行 / 面板的长滚动区里：End / Home 归它们（浏览器默认），对话区不动
  await press("Home");
  for (const html of ['<div class="nx-row" role="option" tabindex="0">行</div>', '<div class="nx-panel-body"><button type="button">面板里的键</button></div>']) {
    const host = document.createElement("div"); host.innerHTML = html; document.body.appendChild(host);
    const f = host.querySelector<HTMLElement>("[tabindex],button")!; f.focus();
    await act(async () => { f.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true, cancelable: true })); await flush(); });
    expect(el.scrollTop).toBe(0);
    host.remove();
  }
  await press("End");
  const ta = document.createElement("textarea"); document.body.appendChild(ta); ta.focus();
  await act(async () => { ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true, cancelable: true })); await flush(); });
  expect(el.scrollTop).toBe(bottom(el));   // 输入框里 Home 是光标的
  ta.remove();
  render(null, root);
});

/** 做完的事（W18）：一张汇报卡 + 若干条答复；rect 的 top 自己给（happy-dom 不排版） */
function Done({ tops, card }: { tops: number[]; card: number | null }) {
  const f = useFollow(tops.length, "done", replyAnchor, "start");
  const at = (top: number) => (el: HTMLElement | null) => { if (el) el.getBoundingClientRect = () => ({ top, bottom: top + 40, left: 0, right: 0, width: 0, height: 40, x: 0, y: top, toJSON() {} }) as DOMRect; };
  return h("div", { class: "nx-chat nx-main", ref: f.ref, onScroll: f.onScroll, "data-follow": "" },
    h("div", { class: "nx-main-col" },
      card !== null && h("article", { class: "nx-report", ref: at(card) }, "卡"),
      tops.map((t, i) => h("div", { key: i, class: "nx-msg", "data-role": i % 2 ? "assistant" : "user", "data-i": i, ref: at(t) }, `m${i}`))));
}
async function openDone(root: HTMLElement, tops: number[], card: number | null) {
  const hits: { who: string; block: unknown }[] = [];
  const P = (win as any).HTMLElement.prototype, orig = P.scrollIntoView;
  P.scrollIntoView = function (this: HTMLElement, o: any) { hits.push({ who: this.classList.contains("nx-report") ? "card" : `msg${this.getAttribute("data-i")}`, block: o?.block }); (this.closest(".nx-main") as HTMLElement).scrollTop = 100; };
  await act(async () => { render(h(Done, { tops, card }), root); await flush(); });
  P.scrollIntoView = orig;
  return hits;
}

test("做完的事（W18）：汇报卡和答复开头相距不到半屏停在汇报卡，超过半屏停在答复开头（block start），都不贴底", async () => {
  const root = mount();
  const hits = await openDone(root, [200, 300], 0);   // 卡 0、答复 300：差 300 ≥ 半屏 250（卡很高）→ 停在答复开头
  expect(hits).toEqual([{ who: "msg1", block: "start" }]);
  render(null, root);
  const r2 = mount();
  expect(await openDone(r2, [120, 200], 0)).toEqual([{ who: "card", block: "start" }]);   // 差 200 < 250：卡、答复开头一屏
  expect(main(r2).scrollTop).toBe(100);   // 滚到卡之后不再被贴底拽走
  await act(async () => { render(h(Done, { tops: [120, 200, 260], card: 0 }), r2); await flush(); });   // 内容又长了（同一件事）：不跟随
  expect(main(r2).scrollTop).toBe(100);
  render(null, r2);
});

test("做完的事（W18）：多轮——停在最后一条答复的开头；没有汇报卡也一样；没有答复就照旧贴底", async () => {
  const r1 = mount();
  expect(await openDone(r1, [200, 300, 1800, 1900], 0)).toEqual([{ who: "msg3", block: "start" }]);
  render(null, r1);
  const r2 = mount();
  expect(await openDone(r2, [0, 100], null)).toEqual([{ who: "msg1", block: "start" }]);
  render(null, r2);
  const r3 = mount();
  expect(await openDone(r3, [0], 0)).toEqual([]);
  expect(main(r3).scrollTop).toBe(bottom(main(r3)));
  render(null, r3);
});

/* ---------------- 角色工作区：切事项恢复滚动位置（memory） ---------------- */
const memoryStore = () => {
  const map = new Map<string, number>();
  return { map, memory: { get: (k: string) => (map.has(k) ? map.get(k)! : null), set: (k: string, v: number) => { map.set(k, v); } } };
};
function Mem({ n, k, memory }: { n: number; k: string; memory: any }) {
  const f = useFollow(n, k, undefined, "center", memory);
  return h("div", { class: "nx-chat nx-main", ref: f.ref, onScroll: f.onScroll, "data-follow": "" },
    h("div", { class: "nx-main-col" }, Array.from({ length: n }, (_, i) => h("p", { key: i }, `m${i}`))));
}
test("memory：A→B→A 回到 A 的原位置；首开贴底不算人选的位置，不写 memory", async () => {
  const { map, memory } = memoryStore();
  const root = mount();
  await act(async () => { render(h(Mem, { n: 10, k: "a", memory }), root); await flush(); });
  const el = main(root);
  expect(el.scrollTop).toBe(bottom(el));
  expect(map.has("a")).toBe(false);
  await scrollTo(el, 400);
  expect(map.get("a")).toBe(400);
  await act(async () => { render(h(Mem, { n: 10, k: "b", memory }), root); await flush(); });
  expect(el.scrollTop).toBe(bottom(el));
  await act(async () => { render(h(Mem, { n: 10, k: "a", memory }), root); await flush(); });
  expect(el.scrollTop).toBe(400);
  render(null, root);
});
function DoneMem({ tops, card, k, memory }: { tops: number[]; card: number | null; k: string; memory: any }) {
  const f = useFollow(tops.length, k, replyAnchor, "start", memory);
  const at = (top: number) => (el: HTMLElement | null) => { if (el) el.getBoundingClientRect = () => ({ top, bottom: top + 40, left: 0, right: 0, width: 0, height: 40, x: 0, y: top, toJSON() {} }) as DOMRect; };
  return h("div", { class: "nx-chat nx-main", ref: f.ref, onScroll: f.onScroll, "data-follow": "" },
    h("div", { class: "nx-main-col" },
      card !== null && h("article", { class: "nx-report", ref: at(card) }, "卡"),
      tops.map((t, i) => h("div", { key: i, class: "nx-msg", "data-role": i % 2 ? "assistant" : "user", "data-i": i, ref: at(t) }, `m${i}`))));
}
test("memory：有记住的位置时不再被首开 anchor 拉走；没有记住时首次 done 仍停在答复开头", async () => {
  const { map, memory } = memoryStore();
  const P = (win as any).HTMLElement.prototype, orig = P.scrollIntoView;
  const hits: string[] = [];
  P.scrollIntoView = function (this: HTMLElement) { hits.push(this.className); (this.closest(".nx-main") as HTMLElement).scrollTop = 100; };
  try {
    const r1 = mount();
    await act(async () => { render(h(DoneMem, { tops: [200, 300], card: 0, k: "done", memory }), r1); await flush(); });
    expect(hits).toHaveLength(1);                 // 首次：anchor 生效
    render(null, r1);
    map.set("done", 40);
    hits.length = 0;
    const r2 = mount();
    await act(async () => { render(h(DoneMem, { tops: [200, 300], card: 0, k: "done", memory }), r2); await flush(); });
    expect(hits).toEqual([]);                     // 有记住的位置：以人为准
    expect(main(r2).scrollTop).toBe(40);
    render(null, r2);
  } finally { P.scrollIntoView = orig; }
});

test("移动端触摸拖拽中（touchstart 未结束）：新消息流式增长绝不抢滚回底部", async () => {
  const root = mount();
  await show(root, 10);
  const el = main(root);
  expect(el.scrollTop).toBe(bottom(el));
  // 手指按下开始上滑，即使此刻仍在底部附近，只要尚未松手，流式输出新增内容绝不强制拉回底部
  await act(async () => {
    el.dispatchEvent(new Event("touchstart", { bubbles: true }));
    el.scrollTop = bottom(el) - 30;
    metrics(el).sh = 3400;
    render(h(View, { n: 11, k: "a" }), root);
    await flush();
  });
  expect(el.scrollTop).toBe(2470); // 原先 bottom=2500，上滑 30px 后保持 2470，没被拽到 2900
  // 松手且远离底部后，新消息也不再拽回
  await act(async () => {
    el.scrollTop = 1800;
    window.dispatchEvent(new Event("touchend"));
    metrics(el).sh = 3800;
    render(h(View, { n: 12, k: "a" }), root);
    await flush();
  });
  expect(el.scrollTop).toBe(1800);
  render(null, root);
});

test("移动端软键盘或请求坞收起导致视口变高（clientHeight 变大）：上翻阅读态不会被误判回贴底", async () => {
  const root = mount();
  await show(root, 10);
  const el = main(root);
  // 模拟移动端软键盘弹出时视口较小（ch=300），用户上翻 120px（离底 > NEAR=80，离开贴底态）
  metrics(el).sh = 2000;
  metrics(el).ch = 300;
  await scrollTo(el, 1580); // gap = 2000 - 1580 - 300 = 120 > 80 => atBottom = false
  // 软键盘收起：视口高度瞬间增大到 500，浏览器触发 scroll 且新 gap = 2000 - 1580 - 500 = -80（夹到 1500，gap=0）
  await act(async () => {
    metrics(el).ch = 500;
    el.scrollTop = 1500; // 浏览器自动 clamp 到新的 maxScrollTop
    el.dispatchEvent(new Event("scroll"));
    await flush();
  });
  // 之后后台有新消息进入（sh 增长到 2600）：不能因为刚才高度变化误把人拽回 2100
  metrics(el).sh = 2600;
  await show(root, 11);
  expect(el.scrollTop).toBe(1500);
  render(null, root);
});

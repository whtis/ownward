import { expect, test } from "bun:test";
import { useDomHarness } from "../../test/dom-harness.ts";

const { win, mount, h, unmount } = useDomHarness({ resetRouter: false, cleanupEach: true });

test("普通浏览器保持列表层级，滚动事件交给原处理器", async () => {
  const { SidebarScroll } = await import("./SidebarScroll.tsx");
  const ref = { current: null as HTMLDivElement | null };
  let scrolls = 0;
  const root = await mount(h(SidebarScroll, { scrollRef: ref, onScroll: () => scrolls++ }, h("button", {})));
  expect(root.querySelector(".nx-sb-matters > button")).toBeTruthy();
  ref.current!.dispatchEvent(new Event("scroll"));
  expect(scrolls).toBe(1);
});

test("桌面壳在整层与分块之间切换时刷新滚动层，保留焦点、滚动位置和原样式", async () => {
  const { SidebarScroll } = await import("./SidebarScroll.tsx");
  const original = globalThis.ResizeObserver;
  const observed = new Set<Element>();
  let resize: () => void;
  (globalThis as any).ResizeObserver = class {
    constructor(cb: () => void) { resize = cb; }
    observe(el: Element) { observed.add(el); }
    disconnect() { observed.clear(); }
  };
  (win as any).__ownwardDesktop = { isDesktop: true };
  let ratio = 2;
  Object.defineProperty(win, "devicePixelRatio", { configurable: true, get: () => ratio });
  try {
    const ref = { current: null as HTMLDivElement | null };
    const root = await mount(h(SidebarScroll, { scrollRef: ref }, h("button", {})));
    const list = ref.current!, button = root.querySelector("button")!;
    expect(observed.has(list)).toBe(true);
    expect(observed.has(button.parentElement!)).toBe(true);
    button.focus();
    list.style.overflowY = "scroll";
    let height = 1994, layouts = 0, top = 110;
    // 模拟 WebKit 在临时布局时丢失滚动位置，检查同一帧恢复。
    Object.defineProperties(list, {
      clientHeight: { value: 570 },
      scrollHeight: { get: () => height },
      scrollTop: { get: () => top, set: (v) => { top = v; } },
      offsetHeight: { get() {
        expect(list.style.overflowY).toBe("hidden");
        layouts++;
        top = 0;
        return 570;
      } },
    });
    resize!();
    const baseline = layouts;
    for (height of [2040, 2048, 1994]) resize!();
    expect(layouts).toBe(baseline);
    for (height of [2180, 2056, 1994, 2180, 1994]) resize!();
    expect(layouts - baseline).toBe(4);
    expect(list.style.overflowY).toBe("scroll");
    expect(list.scrollTop).toBe(110);
    expect(document.activeElement).toBe(button);

    ratio = 2.5;
    win.dispatchEvent(new Event("resize"));
    expect(layouts - baseline).toBe(5);
    ratio = 1;
    win.dispatchEvent(new Event("resize"));
    expect(layouts - baseline).toBe(6);
    for (height of [2048, 2049, 2180, 2048]) resize!();
    expect(layouts - baseline).toBe(8);
    unmount(root);
    expect(observed.size).toBe(0);
    ratio = 2.5;
    win.dispatchEvent(new Event("resize"));
    expect(layouts - baseline).toBe(8);
  } finally {
    globalThis.ResizeObserver = original;
    delete (win as any).__ownwardDesktop;
    Reflect.deleteProperty(win, "devicePixelRatio");
  }
});

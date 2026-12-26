// 统一可拖拽分割条 DOM 冒烟测试（happy-dom）：拖拽调宽、双击复位、键盘调整、吸附折叠与全局拖拽态清理。
import { expect, test } from "bun:test";
import { useDomHarness } from "../../test/dom-harness.ts";

const g = globalThis as any;
const { h, render, act } = useDomHarness({
  url: "http://127.0.0.1:4517/?tab=work",
  width: 1440,
  height: 900,
  resetRouter: false,
});

test("SplitHandle supports pointer drag, dblclick reset, keyboard resize, and snap-collapse", async () => {
  const { SplitHandle } = await import("./SplitHandle.tsx");
  const { PANE_SPECS, paneWidth, resetPaneWidth, syncPanePreferences } = await import("../state/panes.ts");
  localStorage.clear();
  syncPanePreferences();

  const root = document.createElement("div");
  document.body.appendChild(root);

  let collapsedCount = 0;
  const draw = () => act(() => {
    render(
      h(SplitHandle, {
        pane: "rail",
        side: "left",
        label: "调整导航栏宽度",
        value: paneWidth("rail"),
        cssVar: "--nx-rail-w",
        containerWidth: 1440,
        onSnapCollapse: () => { collapsedCount += 1; },
      }),
      root,
    );
  });

  draw();
  const handle = root.querySelector<HTMLElement>('.nx-split-handle[data-split-pane="rail"]')!;
  expect(handle).not.toBeNull();
  expect(handle.getAttribute("role")).toBe("separator");
  expect(handle.getAttribute("aria-valuenow")).toBe("248");

  // 1) 拖拽向右 60px → 308px，并清理 html[data-nx-resizing]
  const PointerEvt = (g.PointerEvent || g.MouseEvent);
  await act(() => {
    handle.dispatchEvent(new PointerEvt("pointerdown", { button: 0, clientX: 248, pointerId: 1, bubbles: true, cancelable: true }));
  });
  expect(document.documentElement.getAttribute("data-nx-resizing")).toBe("true");
  await act(() => {
    handle.dispatchEvent(new PointerEvt("pointermove", { clientX: 308, pointerId: 1, bubbles: true }));
    handle.dispatchEvent(new PointerEvt("pointerup", { clientX: 308, pointerId: 1, bubbles: true }));
  });
  expect(document.documentElement.getAttribute("data-nx-resizing")).toBeNull();
  expect(paneWidth("rail")).toBe(308);
  expect(localStorage.getItem(PANE_SPECS.rail.key)).toBe("308");
  expect(root.style.getPropertyValue("--nx-rail-w")).toBe("308px");

  // 2) 键盘 Shift+ArrowRight +48px → 356px
  draw();
  await act(() => {
    handle.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", shiftKey: true, bubbles: true, cancelable: true }));
  });
  expect(paneWidth("rail")).toBe(356);

  // 3) 拖窄越过 snapCollapseBelow (148px) → 触发折叠且不覆盖已存宽度 356px
  draw();
  await act(() => {
    handle.dispatchEvent(new PointerEvt("pointerdown", { button: 0, clientX: 356, pointerId: 2, bubbles: true, cancelable: true }));
    handle.dispatchEvent(new PointerEvt("pointermove", { clientX: 110, pointerId: 2, bubbles: true }));
    handle.dispatchEvent(new PointerEvt("pointerup", { clientX: 110, pointerId: 2, bubbles: true }));
  });
  expect(collapsedCount).toBe(1);
  expect(paneWidth("rail")).toBe(356);

  // 4) 双击复位回默认 248px
  draw();
  await act(() => {
    handle.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
  });
  expect(paneWidth("rail")).toBe(248);
  expect(root.style.getPropertyValue("--nx-rail-w")).toBe("248px");

  // 5) 右侧面板 side="right"：ArrowLeft 应增宽面板（分割线向左移）
  resetPaneWidth("drawer");
  act(() => {
    render(
      h(SplitHandle, {
        pane: "drawer",
        side: "right",
        label: "调整过程与改动面板宽度",
        value: paneWidth("drawer"),
        cssVar: "--nx-drawer-w",
        containerWidth: 1186,
      }),
      root,
    );
  });
  const rightHandle = root.querySelector<HTMLElement>('.nx-split-handle[data-split-pane="drawer"]')!;
  await act(() => {
    rightHandle.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true }));
  });
  expect(paneWidth("drawer")).toBe(436);

  render(null, root);
  root.remove();
});

test("分享列表双击复位保留默认偏好，窄分栏仍为正文留宽", async () => {
  const { SplitHandle } = await import("./SplitHandle.tsx");
  const { paneWidth, resetPaneWidth } = await import("../state/panes.ts");
  resetPaneWidth("shares");
  const root = document.createElement("div");
  document.body.appendChild(root);
  await act(() => render(h(SplitHandle, {
    pane: "shares", side: "left", label: "调整分享列表宽度",
    value: 240, cssVar: "--nx-shares-side-w", containerWidth: 480,
  }), root));
  await act(() => {
    root.querySelector('[data-split-pane="shares"]')!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
  });
  expect(root.style.getPropertyValue("--nx-shares-side-w")).toBe("240px");
  expect(paneWidth("shares")).toBe(308);
  render(null, root);
  root.remove();
});

import { expect, test } from "bun:test";
import { selectionPosition, selectionSize } from "./selection-position.ts";

const box = (left: number, right: number, top: number, bottom = top + 17) => ({ left, right, top, bottom });
const bounds = box(0, 400, 0, 300);
const desktop = selectionSize(true, false), mobile = selectionSize(true, true);
const place = (lines: ReturnType<typeof box>[], text: typeof lines = [], size = desktop) =>
  selectionPosition(bounds, lines, () => text, size)!;

test("短选区贴在整行正文之后，避开分段的链接和未选中的尾句", () => {
  const pos = place([box(50, 110, 130)], [box(160, 205, 130), box(110, 160, 130)]);
  expect(pos.left).toBe(213);
  expect(pos.top).toBeLessThan(130);
  expect(pos.top + 30).toBeGreaterThan(147);
});

test("只选中间一条时，上下更长的列表项不会把工具栏推远", () => {
  const line = box(40, 214, 90);
  const otherLines = [box(40, 310, 65), box(40, 350, 115)];
  const pos = place([line], otherLines);
  expect(pos).toEqual(place([line]));
  expect(pos.left).toBe(222);
  expect(pos.top + 15).toBe((line.top + line.bottom) / 2);
});

test("多行划到行内代码时，跟随最后的列表项，不跳到首行上面的链接", () => {
  const selected = [box(20, 80, 44), box(40, 390, 70, 92), box(40, 268, 72),
    box(40, 390, 95, 117), box(40, 252, 97), box(40, 100, 122), box(106, 128, 124, 139)];
  const pos = place(selected, [box(128, 181, 124), box(185, 300, 122), box(20, 380, 159)]);
  expect(pos.left).toBe(308);
  expect(pos.top).toBeGreaterThanOrEqual(117);
  expect(pos.top).toBeLessThan(139);
});

test("选了一句的开头，末尾还有长段文字时仍然在本行行尾", () => {
  const pos = place([box(42, 96, 105)], [box(96, 320, 105), box(20, 360, 141), box(10, 390, 184)]);
  expect(pos).toEqual({ left: 328, top: 98.5 });
});

test("行尾放不下时紧贴选字右下，只有靠右才往回收", () => {
  expect(place([box(40, 140, 116)], [box(140, 380, 116)])).toEqual({ left: 148, top: 141 });
  expect(place([box(300, 370, 116)])).toEqual({ left: 330, top: 141 });
  const narrow = selectionPosition(box(0, 390, 49, 454), [box(158, 344, 132)],
    () => [box(344, 374, 132), box(44, 182, 155), box(44, 374, 192)], mobile);
  expect(narrow).toEqual({ left: 292, top: 157 });
  expect(narrow!.top - mobile.hitPad).toBeGreaterThanOrEqual(149);
  expect(narrow!.top + mobile.height).toBeLessThan(192);
});

test("多行选区靠上时放整段下方，靠下时放整段上方，两侧都不越界", () => {
  for (const size of [desktop, mobile]) {
    const top = place([box(310, 390, 3), box(5, 395, 26), box(5, 393, 49)], [], size);
    expect(top.top).toBeGreaterThan(66);
    expect(top.left + size.width).toBeLessThanOrEqual(392);
    const bottom = place([box(3, 391, 232), box(3, 399, 255), box(3, 399, 278)], [], size);
    expect(bottom.top + size.height + size.hitPad).toBeLessThanOrEqual(232);
    expect(bottom.left).toBeGreaterThanOrEqual(8);
  }
});

test("窄屏贴底换行，末行右边的按钮放不下时上翻，不盖住首行未选的半句", () => {
  const pos = selectionPosition(box(0, 390, 49, 454), [box(246, 375, 403), box(44, 87, 426)],
    () => [box(87, 101, 426)], mobile);
  expect(pos).toEqual({ left: 292, top: 365 });
});

test("长选区首尾都放不下时，在中间短行的右边显示", () => {
  const lines = Array.from({ length: 13 }, (_, i) => box(42, i >= 3 && i <= 6 ? 80 : 382, 10 + 23 * i));
  for (const size of [desktop, mobile]) {
    const pos = place(lines, [], size);
    expect(pos.left).toBeGreaterThan(80);
    expect(pos.top).toBeGreaterThan(lines[2].bottom);
    expect(pos.top + size.height + size.hitPad).toBeLessThan(lines[7].top);
  }
});

test("视口平移后裁到可视区域，已滚出视野或完全无空间时不盖住选字", () => {
  const viewport = box(120, 384, 75, 235);
  const pos = selectionPosition(viewport, [box(355, 410, 206)], () => [], mobile)!;
  expect(pos.left).toBeGreaterThanOrEqual(128);
  expect(pos.left + 90).toBeLessThanOrEqual(376);
  expect(pos.top + mobile.height).toBeLessThanOrEqual(227);
  expect(selectionPosition(viewport, [box(120, 220, 50)], () => { throw Error("不应测量正文"); }, selectionSize(false, false))).toBeNull();
  expect(place([bounds])).toBeNull();
});

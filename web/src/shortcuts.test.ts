// 快捷键解析表（W5 起，W6 按 DESIGN §8 合并）：输入框里不触发、组字 / Alt 不认、a / d 只在审批卡聚焦时、g 前缀两键切 tab、
// 1–7 切 tab、Space 只在不在按钮上时 peek、↑↓ 只在列表里、⌘G / ⌘1 是仅有的两个带修饰键的
import { describe, expect, test } from "bun:test";
import { resolveKey, SHORTCUTS, type KeyCtx } from "./shortcuts.ts";
import { keyboardInset } from "./viewport.ts";
import { cycleTarget } from "./a11y.ts";

const C: KeyCtx = { inField: false, inCard: false, overlay: false, pendingG: false };
const k = (key: string, c: Partial<KeyCtx> = {}, m: Record<string, boolean> = {}) => resolveKey({ key, ...m }, { ...C, ...c });

describe("resolveKey", () => {
  test("单键", () => {
    expect(k("?")).toEqual({ kind: "help" });
    expect(k("j")).toEqual({ kind: "next" });
    expect(k("k")).toEqual({ kind: "prev" });
    expect(k("/")).toEqual({ kind: "search" });
    expect(k("c")).toEqual({ kind: "new" });
    expect(k("Escape")).toEqual({ kind: "back" });
    expect(k("x")).toBeNull();
  });
  test("1–6 切 tab（DESIGN §8）", () => {
    expect(["1", "2", "3", "4", "5", "6"].map((x) => (k(x) as { tab?: string })?.tab)).toEqual(["work", "today", "roles", "notes", "plugins", "settings"]);
    expect(k("7")).toBeNull();
    expect(k("0")).toBeNull();
  });
  test("g 前缀：g w / g t / g r / g n / g p / g o / g s", () => {
    expect(k("g")).toEqual({ kind: "prefix" });
    expect(k("c", { pendingG: true })).toEqual({ kind: "calendar" });
    expect(["w", "t", "r", "n", "p", "o", "s"].map((x) => (k(x, { pendingG: true }) as { tab?: string })?.tab)).toEqual(["work", "today", "roles", "notes", "plugins", "plugins", "settings"]);
    expect(k("j", { pendingG: true })).toBeNull();
  });
  test("Space 是 peek，但焦点在按钮 / 链接上时归它们自己；↑ ↓ 只在焦点已经在列表里时算上下", () => {
    expect(k(" ")).toEqual({ kind: "peek" });
    expect(k(" ", { inButton: true })).toBeNull();
    expect(k("ArrowDown")).toBeNull();
    expect(k("ArrowUp")).toBeNull();
    expect(k("ArrowDown", { inList: true })).toEqual({ kind: "next" });
    expect(k("ArrowUp", { inList: true })).toEqual({ kind: "prev" });
  });
  test("⌘G 切分组、⌘1 列表抽屉（Ctrl 同）；别的带 ⌘ / Ctrl 的不认（⌘K、⌘J 各有各的监听）；弹层开着不认", () => {
    expect(k("g", {}, { metaKey: true })).toEqual({ kind: "group" });
    expect(k("G", {}, { ctrlKey: true })).toEqual({ kind: "group" });
    expect(k("1", {}, { metaKey: true })).toEqual({ kind: "list" });
    expect(k("\\", {}, { metaKey: true })).toEqual({ kind: "sidePane" });
    expect(k("\\", {}, { ctrlKey: true })).toEqual({ kind: "sidePane" });
    expect(k("k", {}, { metaKey: true })).toBeNull();
    expect(k("j", {}, { metaKey: true })).toBeNull();
    expect(k("g", {}, { metaKey: true, shiftKey: true })).toBeNull();
    expect(k("g", { overlay: true }, { metaKey: true })).toBeNull();
    // 输入框里 ⌘G 照样切（不是打字）
    expect(k("g", { inField: true }, { metaKey: true })).toEqual({ kind: "group" });
  });
  test("输入框里、弹层开着、组字中、带 Alt 都不触发（Esc 在输入框 / 弹层里交给它们自己）", () => {
    for (const key of ["?", "j", "/", "c", "g", "a", "Escape", "1", " ", "ArrowDown"]) {
      expect(k(key, { inField: true, inList: true })).toBeNull();
      expect(k(key, { overlay: true, inList: true })).toBeNull();
      expect(k(key, {}, { isComposing: true })).toBeNull();
      expect(k(key, {}, { altKey: true })).toBeNull();
    }
  });
  test("a / d 只在焦点落在审批卡里时", () => {
    expect(k("a")).toBeNull();
    expect(k("d")).toBeNull();
    expect(k("a", { inCard: true })).toEqual({ kind: "approve" });
    expect(k("d", { inCard: true })).toEqual({ kind: "deny" });
  });
  test("End / Home：对话跳到最新 / 回开头（W8-F2）；输入框里归光标（不认）", () => {
    expect(k("End")).toEqual({ kind: "jump", to: "end" });
    expect(k("Home")).toEqual({ kind: "jump", to: "top" });
    expect(k("End", { inList: true })).toBeNull();   // 焦点在列表里：归列表
    expect(k("Home", { inList: true })).toBeNull();
    expect(k("End", { inField: true })).toBeNull();
    expect(k("Home", { inField: true })).toBeNull();
    expect(k("End", { overlay: true })).toBeNull();
    expect(k("End", {}, { metaKey: true })).toBeNull();
  });
  test("快捷键表列全了任务书要的键（W5 的 + DESIGN §8 的）", () => {
    const keys = SHORTCUTS.map(([x]) => x).join(" | ");
    for (const x of ["?", "1-6", "j / k", "↓ / ↑", "Space", "Enter", "Esc", "⌘G", "⌘1", "⌘J", "N", "g w", "g t", "g p", "g s", "/", "c", "a", "d", "⌘K", "End", "Home"]) expect(keys).toContain(x);
  });
});

describe("keyboardInset（软键盘让位）", () => {
  test("键盘占掉的高度；地址栏伸缩这种小差值不算", () => {
    expect(keyboardInset(844, { height: 500, offsetTop: 0 })).toBe(344);
    expect(keyboardInset(844, { height: 790, offsetTop: 0 })).toBe(0);
    expect(keyboardInset(844, { height: 500, offsetTop: 44 })).toBe(300);
    expect(keyboardInset(844, null)).toBe(0);
  });
});

describe("cycleTarget（焦点陷阱）", () => {
  const a = { id: "a" } as unknown as HTMLElement, b = { id: "b" } as unknown as HTMLElement, c = { id: "c" } as unknown as HTMLElement;
  test("最后一个 Tab 回第一个，第一个 Shift+Tab 去最后一个，中间不管；焦点在外面就进来", () => {
    expect(cycleTarget([a, b, c], c, false)).toBe(a);
    expect(cycleTarget([a, b, c], a, true)).toBe(c);
    expect(cycleTarget([a, b, c], b, false)).toBeNull();
    expect(cycleTarget([a, b, c], null, false)).toBe(a);
    expect(cycleTarget([a, b, c], null, true)).toBe(c);
    expect(cycleTarget([], null, false)).toBeNull();
  });
});

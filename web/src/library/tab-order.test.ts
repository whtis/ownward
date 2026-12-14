import { describe, expect, test } from "bun:test";
import {
  DEFAULT_LIBRARY_TABS,
  defaultLibraryRoute,
  firstLibraryTab,
  libraryTabOrder,
  moveLibraryTab,
  normalizeLibraryTabs,
  sameLibraryTabs,
  setLibraryTabOrder,
} from "./tab-order.ts";

describe("资料库页签顺序纯逻辑", () => {
  test("normalizeLibraryTabs 去重、过滤非法项并补齐全部三页签", () => {
    expect(normalizeLibraryTabs(null)).toEqual(["notes", "shares", "files"]);
    expect(normalizeLibraryTabs(["files"])).toEqual(["files", "notes", "shares"]);
    expect(normalizeLibraryTabs(["shares", "bogus", "shares", "files"])).toEqual(["shares", "files", "notes"]);
  });

  test("moveLibraryTab 支持前后移动与越界钳制", () => {
    const base = [...DEFAULT_LIBRARY_TABS];
    expect(moveLibraryTab(base, "files", 0)).toEqual(["files", "notes", "shares"]);
    expect(moveLibraryTab(base, "notes", 2)).toEqual(["shares", "files", "notes"]);
    expect(moveLibraryTab(base, "notes", -3)).toEqual(["notes", "shares", "files"]);
    expect(moveLibraryTab(base, "files", 99)).toEqual(["notes", "shares", "files"]);
  });

  test("setLibraryTabOrder 联动 firstLibraryTab 与 defaultLibraryRoute", () => {
    setLibraryTabOrder(["files", "shares", "notes"], false);
    expect(firstLibraryTab()).toBe("files");
    expect(defaultLibraryRoute()).toEqual({ tab: "notes", libraryTab: "files", shareId: null, path: null, item: null });
    expect(sameLibraryTabs(libraryTabOrder.value, ["files", "shares", "notes"])).toBe(true);

    setLibraryTabOrder(["notes", "shares", "files"], false);
    expect(firstLibraryTab()).toBe("notes");
    expect(defaultLibraryRoute()).toEqual({ tab: "notes", libraryTab: null, shareId: null, path: null, item: null });
  });
});

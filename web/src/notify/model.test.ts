import { expect, test } from "bun:test";
import { isPresent, PRESENCE_IDLE_MS, titleWith, toastOf } from "./model.ts";

test("在场：聚焦 + 可见 + 10 分钟内真有人操作过才算（只看 focus 不够）", () => {
  const now = 1_000_000_000;
  expect(isPresent({ focused: true, hidden: false, lastInteractionAt: now - 1000, now })).toBe(true);
  expect(isPresent({ focused: true, hidden: false, lastInteractionAt: now - PRESENCE_IDLE_MS, now })).toBe(false);   // 窗口开着没人管
  expect(isPresent({ focused: false, hidden: false, lastInteractionAt: now, now })).toBe(false);
  expect(isPresent({ focused: true, hidden: true, lastInteractionAt: now, now })).toBe(false);
});

test("只有 kind=notify 才弹；链接只放行 http(s)", () => {
  expect(toastOf({ kind: "record", text: "x" }, 1)).toBeNull();
  expect(toastOf({ kind: "notify", text: "  " }, 1)).toBeNull();
  expect(toastOf({ kind: "notify", text: "PR 被合了", link: "javascript:alert(1)", source: "github", ts: "2026-11-04T10:00:00Z" }, 3)).toEqual({ key: "2026-11-04T10:00:00Z#3", text: "PR 被合了", source: "github", url: "", ts: "2026-11-04T10:00:00Z" });
  expect(toastOf({ kind: "notify", text: "x", link: "https://github.com/a/b/pull/1", id: "f1" }, 1)?.url).toBe("https://github.com/a/b/pull/1");
});

test("标题未读数：0 不带，超过 99 写 99+", () => {
  expect(titleWith("Ownward", 0)).toBe("Ownward");
  expect(titleWith("Ownward", 3)).toBe("(3) Ownward");
  expect(titleWith("Ownward", 120)).toBe("(99+) Ownward");
});

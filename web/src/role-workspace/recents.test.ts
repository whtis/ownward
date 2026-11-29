// 「最近用过的事项」的本地记录：MRU 顺序、坏数据 / 存不下时的降级、有限大小。
// 只跑纯逻辑（不装 DOM）：localStorage 用内存桩，模块在桩装好之后再 import。
import { afterAll, beforeEach, expect, test } from "bun:test";

const KEY = "ownward-role-recents-v1";
const mem: Record<string, string> = {};
let failWrites = false;
const saved = (globalThis as any).localStorage;
(globalThis as any).localStorage = {
  getItem: (k: string) => (k in mem ? mem[k] : null),
  setItem: (k: string, v: string) => { if (failWrites) throw new Error("quota"); mem[k] = String(v); },
  removeItem: (k: string) => { delete mem[k]; },
};
const recents = await import("./recents.ts");

afterAll(() => { (globalThis as any).localStorage = saved; });
beforeEach(() => { for (const k of Object.keys(mem)) delete mem[k]; failWrites = false; recents.resetRecentsForTests(); });

test("visits move a matter to the front, dedupe, and persist per role", () => {
  recents.visitRecent("a", "t1");
  recents.visitRecent("a", "t2");
  recents.visitRecent("a", "t1");
  expect(recents.recentsOf("a")).toEqual(["t1", "t2"]);
  expect(recents.recentsOf("b")).toEqual([]);
  recents.visitRecent("b", "x");
  expect(JSON.parse(mem[KEY])).toEqual({ a: ["t1", "t2"], b: ["x"] });
});

test("the first seed keeps visited matters first and fills the rest from candidates, once", () => {
  recents.visitRecent("a", "b");                       // 页面一打开就访问了当前事项
  recents.seedRecents("a", ["a", "b", "c"]);           // 候选回来：已访问的在前，补足
  expect(recents.recentsOf("a")).toEqual(["b", "a", "c"]);
  recents.seedRecents("a", ["z"]);                     // 已经种过：不覆盖、不自动补位
  expect(recents.recentsOf("a")).toEqual(["b", "a", "c"]);
  // MRU 全部失效后固定一次 fallback；之后再调不会反复改
  recents.replaceRecents("a", ["c", "b"]);
  expect(recents.recentsOf("a")).toEqual(["c", "b"]);
});

test("archiving drops just that matter; the rest keeps its order", () => {
  recents.seedRecents("a", ["a", "b", "c"]);
  recents.dropRecent("a", "b");
  expect(recents.recentsOf("a")).toEqual(["a", "c"]);
  recents.dropRecent("a", "gone");
  expect(recents.recentsOf("a")).toEqual(["a", "c"]);
});

test("bad JSON / wrong shapes never break the list; only sane ids survive", () => {
  expect(recents.cleanRecents(null)).toEqual({});
  expect(recents.cleanRecents("nope")).toEqual({});
  expect(recents.cleanRecents([1, 2])).toEqual({});
  expect(recents.cleanRecents({ "role:a": "t1", "role:b": [1, null, "t2", "t2", ""] })).toEqual({ "role:b": ["t2"] });
  expect(recents.cleanRecents({ ["x".repeat(201)]: ["t1"] })).toEqual({});
});

test("storage failures fall back to memory instead of throwing", () => {
  failWrites = true;
  expect(() => recents.visitRecent("role:a", "t1")).not.toThrow();
  expect(recents.recentsOf("role:a")).toEqual(["t1"]);
  expect(mem[KEY]).toBeUndefined();
  failWrites = false;
  recents.visitRecent("role:a", "t2");
  expect(JSON.parse(mem[KEY])["role:a"]).toEqual(["t2", "t1"]);
});

test("the book is bounded: many roles and many ids per role both get trimmed", () => {
  for (let i = 0; i < 40; i++) recents.visitRecent(`role:${i}`, `t${i}`);
  const book = JSON.parse(mem[KEY]) as Record<string, string[]>;
  expect(Object.keys(book).length).toBeLessThanOrEqual(24);
  expect(book["role:39"]).toEqual(["t39"]);            // 最近动过的还在
  for (let i = 0; i < 30; i++) recents.visitRecent("role:one", `n${i}`);
  expect(recents.recentsOf("role:one")).toHaveLength(12);
  expect(recents.recentsOf("role:one")[0]).toBe("n29");
});

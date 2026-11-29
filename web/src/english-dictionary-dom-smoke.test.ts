import { afterEach, beforeEach, expect, test } from "bun:test";
import { loadEnglishDictionary } from "./english-dictionary.ts";

const globals = globalThis as unknown as { window?: Partial<Window>; document?: unknown };
const saved = { window: globals.window, document: globals.document };
function scriptStub() {
  return { src: "", async: false, onload: () => {}, onerror: () => {}, remove: () => {} };
}
let requested: ReturnType<typeof scriptStub>[];

beforeEach(() => {
  requested = [];
  globals.window = {};
  globals.document = { createElement: scriptStub, head: { append: (script: ReturnType<typeof scriptStub>) => requested.push(script) } };
});
afterEach(() => Object.assign(globals, saved));

test("引导、挂载和设置搜索共用同一次英文词典请求", async () => {
  const boot = loadEnglishDictionary();
  expect(loadEnglishDictionary()).toBe(boot);
  expect(requested).toHaveLength(1);
  expect(requested[0]).toMatchObject({ src: "/i18n-en.js", async: true });
  const en = { "工作": "Work" };
  globals.window!.I18N_EN = en;
  requested[0]!.onload();
  expect(await boot).toBe(en);
  expect(await loadEnglishDictionary()).toBe(en);
  expect(requested).toHaveLength(1);
});

test("英文词典请求失败后返回空词典，启动可以继续", async () => {
  const loading = loadEnglishDictionary();
  requested[0]!.onerror();
  expect(await loading).toEqual({});
  expect(await loadEnglishDictionary()).toEqual({});
  expect(requested).toHaveLength(1);
});

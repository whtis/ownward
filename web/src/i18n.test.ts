// 界面语言的优先级（W6 信息规则「语言」）：localStorage 显式 zh / en > 壳 HTML 的 <html lang>（daemon 按 config.lang 写）> 浏览器语言。
// 模块加载时会读 document / navigator：先桩一个最小 document 再动态 import，只测纯函数 resolveLang。
import { expect, test } from "bun:test";

(globalThis as unknown as { document: unknown }).document ??= { documentElement: { lang: "" } };
(globalThis as unknown as { window: unknown }).window ??= {};   // bun 的 navigator.language 是英文，模块会去 window.I18N_EN 拿词典

test("auto：先看壳上的 <html lang>（zh-CN / en），只有它是空或 auto 时才看浏览器", async () => {
  const { resolveLang } = await import("./i18n.ts");
  const browserEn = ["en-US", "en"], browserZh = ["zh-CN", "en"];
  expect(resolveLang("auto", "zh-CN", browserEn)).toBe("zh");      // config.lang=zh：浏览器是英文也中文
  expect(resolveLang("auto", "en", browserZh)).toBe("en");         // config.lang=en
  expect(resolveLang("auto", "auto", browserZh)).toBe("zh");       // config.lang=auto：看浏览器
  expect(resolveLang("auto", "auto", browserEn)).toBe("en");
  expect(resolveLang("auto", "", browserZh)).toBe("zh");           // 老壳没写 lang：也看浏览器
  expect(resolveLang("auto", "", ["ja-JP"])).toBe("en");           // 浏览器里没有中文：英文
  expect(resolveLang("auto", " ZH-Hans ", browserEn)).toBe("zh");  // 大小写 / 空白不挑
  expect(resolveLang("auto", "fr", browserZh)).toBe("zh");         // 认不出的 lang 当没写
});

test("localStorage 显式选过的 zh / en 压过壳与浏览器", async () => {
  const { resolveLang } = await import("./i18n.ts");
  expect(resolveLang("en", "zh-CN", ["zh-CN"])).toBe("en");
  expect(resolveLang("zh", "en", ["en-US"])).toBe("zh");
});

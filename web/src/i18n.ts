// 界面语言：中文是源语言（键 = 中文原文），英文词典暂时复用旧 web 的 /i18n-en.js（classic script 挂 window.I18N_EN）。
// 偏好与旧 web 共用 localStorage 键 ownward-lang（auto | zh | en）——两个前端切一处两处都生效。
// 优先级（W6 信息规则「语言」）：localStorage 显式 zh / en > daemon 按 config.lang 写进壳 HTML 的 <html lang>（zh-CN / en，server.ts shellHtmlWithLang）
// > 浏览器语言（只有壳上是空或 auto——也就是 config.lang=auto——才看）。界面壳与服务端生成的内容因此同一种语言。
// 和旧 i18n.js 不同：这里不用 MutationObserver 扫 DOM，组件里显式 t("中文")。

export type Lang = "zh" | "en";
export type LangPref = "auto" | Lang;

const KEY = "ownward-lang";

function readPref(): LangPref {
  let pref = "auto";
  try { pref = localStorage.getItem(KEY) || "auto"; } catch { /* 隐私模式：按 auto */ }
  return pref === "zh" || pref === "en" ? pref : "auto";
}

/** 纯函数（有单测 i18n.test.ts）：pref 是 localStorage 的偏好；htmlLang 是壳上 <html lang>（daemon 按 config.lang 写的）；langs 是浏览器首选语言 */
export function resolveLang(pref: LangPref, htmlLang: string, langs: readonly string[]): Lang {
  if (pref !== "auto") return pref;
  const h = (htmlLang || "").trim().toLowerCase();
  if (/^zh\b/.test(h)) return "zh";
  if (/^en\b/.test(h)) return "en";
  return langs.some((l) => /^zh\b/i.test(l || "")) ? "zh" : "en";
}

export const langPref: LangPref = readPref();
// 壳上的 lang 要在下面赋值之前读：赋完就是解析结果，不再是 daemon 写的配置
export const lang: Lang = resolveLang(langPref, document.documentElement.lang, navigator.languages?.length ? navigator.languages : [navigator.language || ""]);
export const locale = lang === "en" ? "en-US" : "zh-CN";
document.documentElement.lang = lang === "en" ? "en" : "zh-CN";

/** t("{0} 件待分流", n)：查不到英文就原样返回中文；{N} 按参数替换 */
export function t(key: string, ...args: Array<string | number>): string {
  const s = (lang === "en" && window.I18N_EN?.[key]) || key;
  return args.length ? s.replace(/\{(\d+)\}/g, (m, i) => (args[Number(i)] !== undefined ? String(args[Number(i)]) : m)) : s;
}

/** 切语言：存偏好后整页重载（和旧 web 一致） */
export function setLang(next: LangPref) {
  try { localStorage.setItem(KEY, next); } catch { /* 存不住就只能本次 */ }
  location.reload();
}

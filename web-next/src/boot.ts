// 首屏绘制前：
// 1) 在 router.ts 规范化查询串之前先固化 ?shell=ios|android 与 ?lang=zh|en；
// 2) 回放皮肤（data-theme / data-palette / --accent）并按需预取英文词典。
import { applySkinBoot, loadEnglishDictionary } from "./v4-boot-bridge.js";

try {
  const sp = new URLSearchParams(window.location.search);
  const shell = sp.get("shell");
  if (shell === "ios" || shell === "android") {
    sessionStorage.setItem("ownward-next-shell", shell);
    document.documentElement.dataset.nextShell = shell;
  } else {
    const savedShell = sessionStorage.getItem("ownward-next-shell");
    if (savedShell === "ios" || savedShell === "android") {
      document.documentElement.dataset.nextShell = savedShell;
    }
  }
  const urlLang = sp.get("lang");
  if (urlLang === "zh" || urlLang === "en") {
    localStorage.setItem("ownward-lang", urlLang);
  }
} catch { /* ignore storage errors */ }

applySkinBoot();

try {
  const pref = localStorage.getItem("ownward-lang") || "auto";
  const htmlLang = (document.documentElement.lang || "").toLowerCase();
  const isEn =
    pref === "en" ||
    (pref === "auto" && (htmlLang.startsWith("en") || (!htmlLang.startsWith("zh") && !(navigator.languages || [navigator.language]).some((l) => /^zh\b/i.test(l || "")))));
  if (isEn) void loadEnglishDictionary();
} catch { /* ignore */ }

// 首屏绘制前回放皮肤。英文界面同时发起词典请求，由 main.js 等待结果；引导脚本本身不等网络。
import { applySkinBoot } from "./skin.ts";
import { lang } from "./i18n.ts";
import { loadEnglishDictionary } from "./english-dictionary.ts";

applySkinBoot();
if (lang === "en") void loadEnglishDictionary();

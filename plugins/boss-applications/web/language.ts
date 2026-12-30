import { english } from "./translations.ts";

// 在工作台的 i18n 模块读取 HTML 语言之前继承宿主页面的选择。
if (window !== window.parent) document.documentElement.lang = window.parent.document.documentElement.lang;
window.I18N_EN = { ...window.parent.I18N_EN, ...english };

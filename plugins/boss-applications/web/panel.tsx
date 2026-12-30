import "./language.ts";
import { render } from "preact";
import { ConfirmHost } from "../../../web/src/settings/Confirm.tsx";
import { BossPanel } from "./BossPanel.tsx";

// 只随打开的插件面板加载。沿用工作台的主题和语言，不往宿主注入脚本或样式。
const root = document.documentElement;
const parentRoot = window.parent.document.documentElement;
const theme = () => {
  for (const key of ["data-theme", "data-palette"]) {
    const value = parentRoot.getAttribute(key);
    if (value) root.setAttribute(key, value);
    else root.removeAttribute(key);
  }
};
if (window !== window.parent) {
  theme();
  const observer = new MutationObserver(theme);
  observer.observe(parentRoot, { attributes: true, attributeFilter: ["data-theme", "data-palette"] });
  window.addEventListener("pagehide", () => observer.disconnect(), { once: true });
}
render(<><BossPanel /><ConfirmHost /></>, document.getElementById("applications")!);

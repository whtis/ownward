// 入口：ES module（index.html 里 type=module，解析完才跑）。皮肤已由 boot.js 在首屏前回放过，这里再放一次无害（幂等）；DOM 就绪后挂载。
import "./styles.ts";
import { render } from "preact";
import { applySkinBoot } from "./skin.ts";
import { App } from "./app.tsx";
import { startLive } from "./state.ts";
import { lang } from "./i18n.ts";
import { loadEnglishDictionary } from "./english-dictionary.ts";

applySkinBoot();

function mount() {
  const root = document.getElementById("app");
  if (!root) throw new Error("#app 挂载点不存在");
  // 首屏计时点（W5）：main.js 解析执行完、壳挂上的时刻，CDP / performance.getEntriesByName("nx-mounted") 读
  try { performance.mark("nx-main-start"); } catch { /* 老浏览器没有 mark */ }
  render(<App />, root);
  startLive();
  try { performance.mark("nx-mounted"); } catch { /* 同上 */ }
  // 冒烟（scripts/stage-smoke.ts）以页面第一行 console 输出作为「HTML 开始执行」的计时起点，别删
  console.info("[ownward-next] shell mounted");
}

function start() {
  if (lang === "en") void loadEnglishDictionary().then(mount);
  else mount();
}

if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start, { once: true });
else start();

// /next 入口：由标准 React 19 (react-dom/client createRoot) 挂载完整 V4 工作台 + NextReactShell。
import "./v4-bridge.js";
import "./next-shell.css";
import { createRoot } from "react-dom/client";
import { NextReactShell } from "./NextReactShell.tsx";
import { applySkinBoot, escBack, lang, loadEnglishDictionary, startLive } from "./v4-bridge.js";

applySkinBoot();

function notifyNativeShellReady() {
  try {
    document.documentElement.dataset.nextReady = "1";
    const w = window as unknown as {
      __ownwardEscBack?: () => boolean;
      webkit?: { messageHandlers?: { ownwardNextReady?: { postMessage: (v: unknown) => void } } };
      OwnwardAndroidBridge?: { onNextReady?: () => void };
    };
    w.__ownwardEscBack = escBack;
    w.webkit?.messageHandlers?.ownwardNextReady?.postMessage({ ready: true });
    w.OwnwardAndroidBridge?.onNextReady?.();
  } catch { /* ignore */ }
}

function mount() {
  const container = document.getElementById("app");
  if (!container) throw new Error("#app 挂载点不存在");
  createRoot(container).render(<NextReactShell />);
  startLive();
  notifyNativeShellReady();
  // stage-smoke.ts 以首行 console 输出作为 HTML 执行计时起点
  console.info("[ownward-react-next] shell mounted");
}

function start() {
  if (lang === "en") void loadEnglishDictionary().then(mount);
  else mount();
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", start, { once: true });
} else {
  start();
}

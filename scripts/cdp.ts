// 无头 Chrome + CDP 的最小封装：web-shots.ts（整套截图）和 stage-smoke.ts（窄屏布局断言）共用。
// 为什么不用 --dump-dom / --screenshot：工作台常开一条 SSE，虚拟时间等不到网络空闲；CDP 法是导航 → 实打实等几秒 → 读 DOM / 截图。
// --disable-features=BackForwardCache：同一个标签页来回导航时 bfcache 会把上一页原样端回来，localStorage 改了也不重新跑脚本。
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

export const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

export interface Cdp {
  /** 发一条 CDP 命令，回 result（出错抛） */
  send: (method: string, params?: Record<string, unknown>) => Promise<any>;
  /** 页面里求值（await promise，按值返回） */
  ev: <T = unknown>(expr: string) => Promise<T>;
  /** 设视口 → 导航 → 等 waitMs */
  open: (url: string, opts?: { width?: number; height?: number; waitMs?: number }) => Promise<void>;
  /** 当前视口截图（png 字节） */
  screenshot: () => Promise<Uint8Array>;
  /** 自上次 take 以来页面抛出的未捕获异常与 console.error（去重，各截 200 字）；两者都清空 */
  takeErrors: () => string[];
  /** 同上，但只要未捕获异常（stage-smoke 的判据：console.error 有的是页面自己照实报的错，不算崩） */
  takeExceptions: () => string[];
  close: () => Promise<void>;
}

function pickFreePort(): number {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = probe.port!;
  probe.stop(true);
  return port;
}

export async function launchCdp(opts: { lang?: string; port?: number } = {}): Promise<Cdp> {
  const port = opts.port || pickFreePort();
  const profile = mkdtempSync(join(tmpdir(), "ownward-cdp-"));
  const chrome = Bun.spawn([CHROME, "--headless=new", "--no-sandbox", "--disable-gpu", "--hide-scrollbars", "--no-first-run", "--no-default-browser-check",
    "--disable-extensions", "--disable-background-networking", "--disable-component-update", `--lang=${opts.lang || "zh-CN"}`,
    "--disable-features=BackForwardCache", `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, "--window-size=1440,900", "about:blank"],
    { stdout: "ignore", stderr: "ignore" });
  const cleanup = async () => { chrome.kill("SIGKILL"); await chrome.exited; rmSync(profile, { recursive: true, force: true }); };
  let targets: { type: string; webSocketDebuggerUrl: string }[] = [];
  for (let i = 0; i < 80 && !targets.some((t) => t.type === "page"); i++) {
    try { targets = await fetch(`http://127.0.0.1:${port}/json`).then((r) => r.json() as Promise<typeof targets>); } catch { /* 还没起来 */ }
    if (!targets.some((t) => t.type === "page")) await Bun.sleep(250);
  }
  const page = targets.find((t) => t.type === "page");
  if (!page) { await cleanup(); throw new Error(`Chrome 20 秒内没开出调试端口 ${port}`); }
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let seq = 0;
  const waiting = new Map<number, { res: (v: any) => void; rej: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  const rejectWaiting = (reason: string) => {
    for (const [, w] of waiting) { clearTimeout(w.timer); w.rej(new Error(reason)); }
    waiting.clear();
  };
  const loadWaiters = new Set<() => void>();
  let errors: string[] = [], exceptions: string[] = [];
  ws.onmessage = (e) => {
    const m = JSON.parse(String(e.data));
    if (m.id && waiting.has(m.id)) {
      const w = waiting.get(m.id)!;
      waiting.delete(m.id);
      clearTimeout(w.timer);
      m.error ? w.rej(new Error(m.error.message)) : w.res(m.result);
    }
    if (m.method === "Page.loadEventFired") { for (const fn of [...loadWaiters]) { loadWaiters.delete(fn); fn(); } }
    if (m.method === "Runtime.exceptionThrown") { const x = String(m.params?.exceptionDetails?.exception?.description || m.params?.exceptionDetails?.text).slice(0, 200); errors.push(x); exceptions.push(x); }
    if (m.method === "Runtime.consoleAPICalled" && m.params?.type === "error") errors.push(m.params.args.map((a: any) => a.value ?? a.description).join(" ").slice(0, 200));
  };
  const send = (method: string, params: Record<string, unknown> = {}) => new Promise<any>((res, rej) => {
    if (ws.readyState !== WebSocket.OPEN) { rej(new Error(`CDP WebSocket 未连接 (${method})`)); return; }
    const i = ++seq;
    const timer = setTimeout(() => { if (waiting.delete(i)) rej(new Error(`CDP 命令超时 (30s): ${method}`)); }, 30_000);
    timer.unref?.();
    waiting.set(i, { res, rej, timer });
    ws.send(JSON.stringify({ id: i, method, params }));
  });
  try {
    await new Promise<void>((res, rej) => { ws.onopen = () => res(); ws.onerror = () => rej(new Error("CDP WebSocket 连不上")); ws.onclose = () => rej(new Error("CDP WebSocket 已断开")); });
    ws.onclose = () => rejectWaiting("CDP WebSocket 已断开");
    ws.onerror = () => rejectWaiting("CDP WebSocket 异常");
    await send("Page.enable"); await send("Runtime.enable");
  } catch (e) {
    rejectWaiting("CDP 初始化失败");
    try { ws.close(); } catch { /* 已断 */ }
    await cleanup();
    throw e;
  }
  const ev = async <T,>(expression: string) => (await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }))?.result?.value as T;
  return {
    send, ev,
    open: async (url, o = {}) => {
      await send("Emulation.setDeviceMetricsOverride", { width: o.width || 1440, height: o.height || 900, deviceScaleFactor: 1, mobile: false });
      let onLoad!: () => void;
      const loaded = new Promise<void>((res) => { onLoad = res; loadWaiters.add(res); });
      try {
        await send("Page.navigate", { url });
        await Promise.race([loaded, Bun.sleep(10_000)]);
      } finally {
        loadWaiters.delete(onLoad);
      }
      await Bun.sleep(o.waitMs ?? 7_000);
    },
    screenshot: async () => Buffer.from((await send("Page.captureScreenshot", { format: "png" })).data, "base64"),
    takeErrors: () => { const out = [...new Set(errors)]; errors = []; exceptions = []; return out; },
    takeExceptions: () => { const out = [...new Set(exceptions)]; errors = []; exceptions = []; return out; },
    close: async () => { rejectWaiting("CDP 已关闭"); try { ws.close(); } catch { /* 已断 */ } await cleanup(); },
  };
}

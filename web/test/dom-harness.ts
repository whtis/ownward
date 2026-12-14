// Web DOM 冒烟测试共享脚手架（happy-dom + Preact + 路由式 fetch / clipboard / 轮询辅助）。
// 独立于 web/src（不进 web/tsconfig.json、不进 scripts/build-web.ts 生产包、不触发 i18n 扫描，也不被 verify.sh 当成 *.test.ts 收集）。
// verify.sh 仍按单文件独立 bun 进程执行每个 *dom-smoke.test.ts，避免跨文件全局 DOM 污染。
import { afterAll, afterEach, beforeAll, expect } from "bun:test";
import { Window } from "happy-dom";

export const DOM_GLOBAL_KEYS = [
  "window", "document", "navigator", "location", "history", "localStorage", "sessionStorage",
  "HTMLElement", "HTMLButtonElement", "HTMLAnchorElement", "HTMLTextAreaElement", "HTMLInputElement",
  "HTMLSelectElement", "HTMLDialogElement", "HTMLDetailsElement", "HTMLCanvasElement",
  "Element", "Node", "Text", "DocumentFragment", "SVGElement",
  "Event", "KeyboardEvent", "MouseEvent", "PointerEvent", "CustomEvent", "PopStateEvent",
  "ClipboardEvent", "DataTransfer", "AbortController", "MutationObserver", "ResizeObserver", "Range", "Image",
  "matchMedia", "getComputedStyle", "getSelection",
  "requestAnimationFrame", "cancelAnimationFrame",
  "addEventListener", "removeEventListener", "dispatchEvent",
] as const;

export type FetchCall = {
  url: string;
  path: string;
  method: string;
  body: any;
  rawBody?: string;
};

export type FetchReq = FetchCall & {
  init?: RequestInit;
  params: URLSearchParams;
};

export type FetchHandler = (req: FetchReq) => unknown | Promise<unknown>;

export type DomWindowOptions = {
  url?: string;
  width?: number;
  height?: number;
  lang?: string;
  clipboard?: boolean;
  fetch?: FetchHandler;
  routes?: Record<string, unknown>;
  defaultReply?: unknown;
  win?: Window;
  calls?: FetchCall[];
  copied?: string[];
};

export type DomHarnessOptions = DomWindowOptions & {
  /** 是否在 beforeAll 重置 router.ts（默认 true） */
  resetRouter?: boolean;
  /** 是否在 afterEach 自动卸载 mount() 创建的根节点并清空 body（默认 false，兼容跨用例复用节点的测试） */
  cleanupEach?: boolean;
  /** beforeAll 完成 DOM 与 Preact 安装后的附加初始化 */
  setup?: () => void | Promise<void>;
  /** afterAll 还原全局前的附加清理 */
  teardown?: () => void | Promise<void>;
};

const UNSET = Symbol("unset");

export function jsonRes(body: unknown, status = 200, headers?: HeadersInit): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...(headers || {}) },
  });
}

function toResponse(value: unknown): Response {
  return value instanceof Response ? value : jsonRes(value, 200);
}

/** 立即在 globalThis 上安装 happy-dom Window，并返回还原句柄（适合需要在 beforeEach 独立建窗的测试）。 */
export function installDomWindow(opts: DomWindowOptions = {}) {
  const baseUrl = opts.url || "http://127.0.0.1:4517/?tab=work";
  const win = opts.win ?? new Window({ url: baseUrl });
  if (opts.width || opts.height) {
    win.happyDOM.setViewport({ width: opts.width ?? 1440, height: opts.height ?? 900 });
  }
  if (opts.lang) {
    win.document.documentElement.lang = opts.lang;
  }

  const g = globalThis as Record<string, any>;
  const saved = new Map<string, unknown>();
  const saveKey = (k: string) => {
    if (!saved.has(k)) saved.set(k, Object.prototype.hasOwnProperty.call(g, k) ? g[k] : UNSET);
  };

  for (const k of DOM_GLOBAL_KEYS) {
    saveKey(k);
    let v = (win as any)[k];
    if (v === undefined && k === "PointerEvent") v = (win as any).MouseEvent;
    g[k] = typeof v === "function" && /^[a-z]/.test(k) ? v.bind(win) : v;
  }

  if (!g.CSS?.escape) {
    saveKey("CSS");
    g.CSS = { ...(g.CSS || {}), escape: (s: string) => String(s).replace(/[^\w-]/g, (c) => `\\${c}`) };
  }

  const copied = opts.copied ?? [];
  if (opts.clipboard) {
    Object.defineProperty(g.navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text: string) => { copied.push(text); },
        readText: async () => copied.at(-1) ?? "",
      },
    });
  }

  const calls = opts.calls ?? [];
  const routes = opts.routes ?? {};
  let handler: FetchHandler | undefined = opts.fetch;
  const fallbackReply = opts.defaultReply !== undefined ? opts.defaultReply : { ok: true };

  saveKey("fetch");
  g.fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" || input instanceof URL ? String(input) : input.url;
    const parsed = new URL(url, baseUrl);
    const path = url.split("?")[0]!;
    const method = (init?.method || (input instanceof Request ? input.method : "GET") || "GET").toUpperCase();
    let body: any = null;
    let rawBody: string | undefined;
    if (typeof init?.body === "string") {
      rawBody = init.body;
      try { body = JSON.parse(init.body); } catch { body = init.body; }
    } else if (init?.body !== undefined && init?.body !== null) {
      body = init.body;
    }
    const call: FetchCall = rawBody !== undefined ? { url, path, method, body, rawBody } : { url, path, method, body };
    calls.push(call);
    const req: FetchReq = { ...call, init, params: parsed.searchParams };

    if (handler) {
      const out = await handler(req);
      if (out !== undefined) return toResponse(out);
    }

    for (const key of [`${method} ${url}`, `${method} ${path}`, url, path]) {
      if (Object.prototype.hasOwnProperty.call(routes, key)) {
        const entry = routes[key];
        if (typeof entry === "function") return toResponse(await (entry as FetchHandler)(req));
        return entry instanceof Response ? entry.clone() : jsonRes(entry, 200);
      }
    }

    return toResponse(typeof fallbackReply === "function" ? await (fallbackReply as FetchHandler)(req) : fallbackReply);
  };

  const restore = () => {
    for (const [k, v] of saved.entries()) {
      if (v === UNSET) delete g[k];
      else g[k] = v;
    }
    win.close();
  };

  return {
    win,
    calls,
    routes,
    copied,
    setFetch: (fn: FetchHandler | undefined) => { handler = fn; },
    restore,
  };
}

export const sleep = (ms = 20): Promise<void> => new Promise((r) => setTimeout(r, ms));

export const btnByText = (root: ParentNode, text: string): HTMLButtonElement | undefined =>
  [...root.querySelectorAll("button")].find((b) => b.textContent?.trim() === text) as HTMLButtonElement | undefined;

/** 标准文件级 DOM 冒烟脚手架：在 beforeAll 安装 happy-dom 与 Preact、重置路由，在 afterAll 完整还原并关窗。 */
export function useDomHarness(opts: DomHarnessOptions = {}) {
  const baseUrl = opts.url || "http://127.0.0.1:4517/?tab=work";
  const win = opts.win ?? new Window({ url: baseUrl });
  const calls: FetchCall[] = opts.calls ?? [];
  const routes: Record<string, unknown> = opts.routes ? { ...opts.routes } : {};
  const copied: string[] = opts.copied ?? [];
  const mountedRoots = new Set<HTMLElement>();
  let customFetch: FetchHandler | undefined = opts.fetch;
  let installed: ReturnType<typeof installDomWindow> | null = null;

  let _h!: typeof import("preact").h;
  let _render!: typeof import("preact").render;
  let _act!: typeof import("preact/test-utils").act;

  const h = ((type: any, props?: any, ...children: any[]) => _h(type, props, ...children)) as typeof import("preact").h;
  const render = ((vnode: any, parent: any) => _render(vnode, parent)) as typeof import("preact").render;
  const act = ((cb: any) => _act(cb)) as typeof import("preact/test-utils").act;

  beforeAll(async () => {
    installed = installDomWindow({
      ...opts,
      win,
      calls,
      routes,
      copied,
      fetch: (req) => customFetch?.(req),
    });
    ({ h: _h, render: _render } = await import("preact"));
    ({ act: _act } = await import("preact/test-utils"));
    if (opts.resetRouter !== false) {
      (await import("../src/router.ts")).resetRouteForTests();
    }
    if (opts.setup) await opts.setup();
  });

  const unmount = (root?: Element | null) => {
    if (!root) return;
    if (_render) _render(null, root);
    root.remove();
    mountedRoots.delete(root as HTMLElement);
  };

  const cleanup = () => {
    for (const root of [...mountedRoots]) unmount(root);
    if (typeof document !== "undefined" && document.body) document.body.innerHTML = "";
  };

  if (opts.cleanupEach) {
    afterEach(() => { cleanup(); });
  }

  afterAll(async () => {
    if (opts.teardown) await opts.teardown();
    cleanup();
    installed?.restore();
    installed = null;
  });

  const mount = async (node: any): Promise<HTMLDivElement> => {
    const root = document.createElement("div");
    document.body.appendChild(root);
    mountedRoots.add(root);
    await act(() => { render(node, root); });
    return root;
  };

  const settle = async (rounds = 2, ms = 25): Promise<void> => {
    for (let i = 0; i < rounds; i++) {
      await act(async () => { await sleep(ms); });
    }
  };

  const until = async <T>(pred: () => T, timeoutMs = 3000, stepMs = 20): Promise<NonNullable<T>> => {
    const deadline = Date.now() + timeoutMs;
    let val = pred();
    while (!val && Date.now() < deadline) {
      await act(async () => { await sleep(stepMs); });
      val = pred();
    }
    expect(Boolean(val)).toBe(true);
    return val as NonNullable<T>;
  };

  const click = async (target: Element | string | null | undefined, settleMs = 20): Promise<HTMLElement> => {
    const el = typeof target === "string" ? document.querySelector(target) : target;
    expect(el).toBeTruthy();
    // Preact test-utils 的 act 在退出时才冲刷 useEffect：先用一次同步 act 触发重绘与 effect（发出 fetch），再用第二拍收异步回包
    await act(() => { (el as HTMLElement).click(); });
    if (settleMs > 0) await act(async () => { await sleep(settleMs); });
    return el as HTMLElement;
  };

  const pressKey = async (
    key: string,
    target?: EventTarget | null,
    init: KeyboardEventInit = {},
    settleMs = 10,
  ): Promise<KeyboardEvent> => {
    const dst = target ?? document.activeElement ?? document.body;
    const ev = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
    await act(() => { dst.dispatchEvent(ev); });
    if (settleMs > 0) await act(async () => { await sleep(settleMs); });
    return ev;
  };

  const inputValue = async (
    el: Element | null | undefined,
    value: string,
    mode: "both" | "input" | "change" = "both",
    settleMs = 5,
  ): Promise<void> => {
    expect(el).toBeTruthy();
    const field = el as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
    await act(() => {
      field.value = value;
      if (mode === "both" || mode === "input") field.dispatchEvent(new Event("input", { bubbles: true }));
      if (mode === "both" || mode === "change") field.dispatchEvent(new Event("change", { bubbles: true }));
    });
    if (settleMs > 0) await act(async () => { await sleep(settleMs); });
  };

  return {
    win,
    h,
    render,
    act,
    mount,
    unmount,
    cleanup,
    sleep,
    settle,
    until,
    click,
    pressKey,
    inputValue,
    calls,
    routes,
    copied,
    jsonRes,
    btnByText,
    setFetch: (fn: FetchHandler | undefined) => { customFetch = fn; },
  };
}

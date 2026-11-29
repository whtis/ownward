// 轻量引擎菜单与侧栏低调短标 DOM 冒烟测试：
// 验证侧栏短标无冗长前缀、浮层无「取消/应用」按钮、模型不重复双列展示、点击即时生效。
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";

const win = new Window({ url: "http://127.0.0.1:4517/" });
win.document.documentElement.lang = "zh-CN";
const g = globalThis as any;
const KEYS = [
  "window", "document", "navigator", "location", "history", "localStorage", "sessionStorage",
  "HTMLElement", "HTMLButtonElement", "Element", "Node", "Text", "Event", "KeyboardEvent", "MouseEvent",
  "matchMedia", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "addEventListener", "removeEventListener",
];
const saved: Record<string, unknown> = {};
const calls: { url: string; body?: unknown }[] = [];
let h: any, render: any, act: any;

beforeAll(async () => {
  for (const k of KEYS) {
    saved[k] = g[k];
    const v = (win as any)[k];
    g[k] = typeof v === "function" && /^[a-z]/.test(k) ? v.bind(win) : v;
  }
  saved.fetch = g.fetch;
  g.fetch = async (input: string, init?: RequestInit) => {
    const url = String(input).split("?")[0]!;
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url, body });
    if (url === "/api/providers/catalog") {
      return new Response(JSON.stringify({
        codex: { defaultModel: "gpt-5.6-sol", models: [{ slug: "gpt-5.6-sol", displayName: "GPT-5.6 Sol", efforts: ["low", "medium", "high"] }] },
        agy: {
          models: ["gemini-4-neon", "gemini-4-carbon"],
          efforts: ["low", "medium", "high"],
          cliDefault: { model: "gemini-4-neon" },
          modelInfo: {
            "gemini-4-neon": { displayName: "Gemini 4 Neon" },
            "gemini-4-carbon": { displayName: "Gemini 4 Carbon" },
          },
          modelEfforts: {
            "gemini-4-neon": ["low", "medium", "high"],
            "gemini-4-carbon": ["low", "medium", "high"],
          },
        },
        enabled: { agy: true, claude: true, codex: true, codebuddy: false },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url === "/api/engine/active" && (!init?.method || init.method === "GET")) {
      return new Response(JSON.stringify({ detectedClis: { agy: { installed: true }, claude: { installed: true }, codex: { installed: true } } }), { status: 200 });
    }
    if (url === "/api/engine/active" && init?.method === "POST") {
      return new Response(JSON.stringify({ ok: true, activeEngine: body }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response("{}", { status: 200 });
  };
  ({ h, render } = await import("preact"));
  ({ act } = await import("preact/test-utils"));
});

afterAll(() => {
  for (const [k, v] of Object.entries(saved)) g[k] = v;
});

beforeEach(async () => {
  calls.length = 0;
  document.body.innerHTML = "";
  const { daemonState } = await import("./state.ts");
  daemonState.value = { activeEngine: { provider: "agy", model: "gemini-4-carbon", effort: "high" } } as any;
});

afterEach(() => { document.body.innerHTML = ""; });

const flush = (ms = 25) => new Promise((r) => setTimeout(r, ms));

test("侧栏短标仅展示低调短名，点开轻量菜单无「取消/应用」按钮，单列显示易读模型名并即时生效", async () => {
  const { ActiveEnginePill } = await import("./ActiveEnginePill.tsx");
  const root = document.createElement("div");
  document.body.appendChild(root);
  await act(() => render(h(ActiveEnginePill, {}), root));

  const trigger = root.querySelector(".nx-sb-engine") as HTMLElement;
  expect(trigger.textContent).toBe("AGY▾");

  await act(async () => { trigger.click(); await flush(25); });
  await act(async () => { await flush(25); });
  await act(async () => { await flush(25); });
  const pop = document.body.querySelector(".nx-etp-pop") as HTMLElement;
  expect(pop).not.toBeNull();
  expect(pop.textContent).not.toContain("应用");
  expect(pop.textContent).not.toContain("取消");
  const carbonRow = [...pop.querySelectorAll(".nx-etp-model")].find((el) => el.textContent?.includes("Gemini 4 Carbon")) as HTMLElement;
  expect(carbonRow).not.toBeNull();
  expect(carbonRow.textContent).not.toContain("gemini-4-carbon");
  expect(carbonRow.textContent).toContain("✓");

  const neonRow = [...pop.querySelectorAll(".nx-etp-model")].find((el) => el.textContent?.includes("Gemini 4 Neon")) as HTMLElement;
  await act(async () => { neonRow.click(); await flush(30); });
  const postCall = calls.find((c) => c.url === "/api/engine/active" && c.body);
  expect(postCall?.body).toEqual({ provider: "agy", model: "gemini-4-neon", effort: "high" });
  expect(document.body.querySelector(".nx-etp-pop")).toBeNull();

  render(null, root);
  await act(async () => { await flush(10); });
});

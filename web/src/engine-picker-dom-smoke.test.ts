// 轻量引擎菜单与侧栏低调短标 DOM 冒烟测试：
// 验证侧栏短标无冗长前缀、浮层无「取消/应用」按钮、模型不重复双列展示、点击即时生效。
import { beforeEach, expect, test } from "bun:test";
import { useDomHarness } from "../test/dom-harness.ts";

const { h, mount, click, until, calls, act } = useDomHarness({
  url: "http://127.0.0.1:4517/",
  lang: "zh-CN",
  cleanupEach: true,
  routes: {
    "/api/work/items": { items: [], columns: {} },
    "/api/assistant": { messages: [] },
    "/api/usage?provider=agy": { ok: true, agy: { status: "ok", windows: [
      { group: "Gemini", label: "5h", percent: 31.8, resetsAt: "2099-01-01T02:00:00Z" },
      { group: "Gemini", label: "周", percent: 65 },
      { group: "Claude/GPT", label: "5h", percent: 0 },
      { group: "Claude/GPT", label: "周", percent: 99.9 },
    ] } },
    "/api/usage": {
      ok: true,
      claude: { windows: [{ label: "5h", percent: 0 }, { label: "周", percent: 100 }] },
      codex: { windows: [{ label: "周", percent: 25 }] },
    },
    "/api/providers/catalog": {
      claude: {
        label: "Claude Code",
        models: ["opus", "sonnet"],
        efforts: ["low", "medium", "high", "xhigh", "max"],
        defaultModel: "opus",
        defaultEffort: "xhigh",
      },
      codex: {
        defaultModel: "gpt-5.6-sol",
        defaultEffort: "high",
        models: [{ slug: "gpt-5.6-sol", displayName: "GPT-5.6 Sol", efforts: ["low", "medium", "high"] }],
      },
      agy: {
        models: ["gemini-4-neon", "gemini-4-carbon"],
        efforts: ["low", "medium", "high"],
        defaultModel: "gemini-4-neon",
        defaultEffort: "high",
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
    },
    "GET /api/engine/active": { detectedClis: { agy: { installed: true }, claude: { installed: true }, codex: { installed: true } } },
    "POST /api/engine/active": ({ body }: { body: unknown }) => ({ ok: true, activeEngine: body }),
  },
  defaultReply: {},
});

beforeEach(async () => {
  calls.length = 0;
  const { daemonState } = await import("./state.ts");
  daemonState.value = { activeEngine: { provider: "agy", model: "gemini-4-carbon", effort: "high" } } as any;
});

test("侧栏短标仅展示低调短名，点开轻量菜单无「取消/应用」按钮，单列显示易读模型名并即时生效", async () => {
  const { ActiveEnginePill } = await import("./ActiveEnginePill.tsx");
  const root = await mount(h(ActiveEnginePill, {}));

  const trigger = root.querySelector(".nx-sb-engine") as HTMLElement;
  expect(trigger.textContent).toBe("AGY▾");

  await click(trigger);
  const carbonRow = await until(() =>
    [...document.body.querySelectorAll<HTMLElement>(".nx-etp-pop .nx-etp-model")].find((el) => el.textContent?.includes("Gemini 4 Carbon")),
  );
  const pop = document.body.querySelector(".nx-etp-pop") as HTMLElement;
  expect(pop.textContent).not.toContain("应用");
  expect(pop.textContent).not.toContain("取消");
  expect(pop.textContent).not.toContain("默认模型");
  expect(carbonRow.textContent).not.toContain("gemini-4-carbon");
  expect(carbonRow.textContent).toContain("✓");

  // 切换到 Claude 时直接落到配置的真实默认模型与思考深度，不出现「默认模型」空项
  const claudeTab = [...pop.querySelectorAll<HTMLElement>('[role="tab"]')].find((el) => el.textContent === "Claude")!;
  await click(claudeTab);
  expect(calls.findLast((c) => c.path === "/api/engine/active" && c.method === "POST")?.body).toEqual({
    provider: "claude", model: "opus", effort: "xhigh",
  });
  const agyTab = [...pop.querySelectorAll<HTMLElement>('[role="tab"]')].find((el) => el.textContent === "AGY")!;
  await click(agyTab);
  const neonRow = [...pop.querySelectorAll(".nx-etp-model")].find((el) => el.textContent?.includes("Gemini 4 Neon")) as HTMLElement;
  await click(neonRow);
  const postCall = calls.findLast((c) => c.path === "/api/engine/active" && c.method === "POST");
  expect(postCall?.body).toEqual({ provider: "agy", model: "gemini-4-neon", effort: "high" });
  await until(() => !document.body.querySelector(".nx-etp-pop"));
});

test("侧栏只显示派发引擎的账号已用额度，折叠、切换和缺数时不串用其他引擎，连接状态独立", async () => {
  const { App } = await import("./app.tsx");
  const { live } = await import("./state.ts");
  const { usage } = await import("./work/meters.tsx");
  live.value = { ok: true, retries: 0, retryInMs: 0 };
  const root = await mount(h(App, {}));
  const quota = () => root.querySelector(".nx-quota")?.textContent || "";
  const connection = () => root.querySelector(".nx-connection")?.textContent || "";
  const choose = async (name: string) => {
    const tab = await until(() => [...document.querySelectorAll(".nx-etp-seg-btn")].find((el) => el.textContent === name));
    await click(tab);
  };
  await until(() => usage.value?.codex && root.querySelector(".nx-sb-engine"));
  expect(quota()).toContain("AGY");
  await until(() => root.querySelector(".nx-agy-groups"));
  expect(quota()).toMatch(/已用.*Gemini.*5h.*32%.*周.*65%.*Claude\/GPT.*5h.*0%.*周.*>99%/);
  expect(root.querySelector(".nx-agy-group .nx-quota-window")?.getAttribute("title")).toContain("重置");
  expect(quota()).not.toContain("25%");
  expect(connection()).toContain("工作台");
  expect(connection()).toContain("已连接");

  await click(".nx-sb-engine");
  await choose("Codex");
  expect(quota()).toContain("Codex");
  expect(quota()).toContain("账号");
  expect(quota()).toContain("已用");
  expect(quota()).toMatch(/周.*25%/);
  expect(quota()).not.toContain("5h");
  await choose("Claude");
  expect(quota()).toContain("Claude");
  expect(quota()).toMatch(/5h\D*0%.*周\D*100%/);
  expect(quota()).not.toContain("25%");

  await click('[data-act="collapse-rail"]');
  expect(root.querySelector(".nx-slim-rail .nx-quota")?.textContent).toContain("Claude");
  expect(quota()).toContain("已用");
  expect(quota()).toMatch(/5h\D*0%.*周\D*100%/);
  await act(() => { live.value = { ok: false, retries: 1, retryInMs: 3000 }; });
  expect(connection()).toContain("重连");
  expect(quota()).toContain("100%");

  await act(() => { usage.value = { ...usage.value, claude: null }; });
  expect(quota()).toContain("Claude");
  expect(quota()).not.toContain("%");
  await click(".nx-rail-engine");
  await choose("Codex");
  expect(quota()).toContain("Codex");
  expect(quota()).toMatch(/周.*25%/);
  await choose("自动");
  expect(quota()).toContain("自动");
  expect(quota()).not.toContain("%");
});

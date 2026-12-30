// 轻量引擎菜单与侧栏低调短标 DOM 冒烟测试：
// 验证侧栏引擎整行可点，值仅显示短名、浮层无「取消/应用」按钮、模型不重复双列展示、点击即时生效。
import { beforeEach, expect, test } from "bun:test";
import { useDomHarness } from "../test/dom-harness.ts";

const { h, mount, click, until, calls, act } = useDomHarness({
  url: "http://127.0.0.1:4517/",
  lang: "zh-CN",
  cleanupEach: true,
  routes: {
    "/api/work/items": { items: [], columns: {} },
    "/api/assistant": { messages: [] },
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

test("侧栏整行可点且引擎值只显示短名，点开轻量菜单无「取消/应用」按钮，单列显示易读模型名并即时生效", async () => {
  const { ActiveEnginePill } = await import("./ActiveEnginePill.tsx");
  const root = await mount(h(ActiveEnginePill, {}));

  const trigger = root.querySelector(".nx-sb-engine") as HTMLElement;
  expect(trigger.querySelector(".nx-nav-label")?.textContent).toBe("当前活跃引擎");
  expect(trigger.querySelector(".nx-sb-engine-v")?.textContent).toBe("AGY");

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

  // 切换到 Claude 时不把默认思考深度写死进 activeEngine.effort（留空回落到「各引擎默认」），界面以 data-default 标出当前回落档位
  const claudeTab = [...pop.querySelectorAll<HTMLElement>('[role="tab"]')].find((el) => el.textContent === "Claude")!;
  await click(claudeTab);
  expect(calls.findLast((c) => c.path === "/api/engine/active" && c.method === "POST")?.body).toEqual({
    provider: "claude", model: "opus", effort: "",
  });
  expect(pop.querySelector('.nx-etp-eff[data-default="true"]')?.textContent).toBe("xhigh");
  expect(pop.querySelector('.nx-etp-eff[data-on="true"]')).toBeNull();
  // 手动点选深度才写死 effort；再次点击同一深度可取消固定恢复跟随引擎默认
  const maxBtn = [...pop.querySelectorAll<HTMLElement>(".nx-etp-eff")].find((el) => el.textContent === "max")!;
  await click(maxBtn);
  expect(calls.findLast((c) => c.path === "/api/engine/active" && c.method === "POST")?.body).toEqual({
    provider: "claude", model: "opus", effort: "max",
  });
  await click(maxBtn);
  expect(calls.findLast((c) => c.path === "/api/engine/active" && c.method === "POST")?.body).toEqual({
    provider: "claude", model: "opus", effort: "",
  });
  // 切回 AGY 并选模型时未手选深度，同样保持 effort 留空
  const agyTab = [...pop.querySelectorAll<HTMLElement>('[role="tab"]')].find((el) => el.textContent === "AGY")!;
  await click(agyTab);
  const neonRow = [...pop.querySelectorAll(".nx-etp-model")].find((el) => el.textContent?.includes("Gemini 4 Neon")) as HTMLElement;
  await click(neonRow);
  const postCall = calls.findLast((c) => c.path === "/api/engine/active" && c.method === "POST");
  expect(postCall?.body).toEqual({ provider: "agy", model: "gemini-4-neon", effort: "" });
  await until(() => !document.body.querySelector(".nx-etp-pop"));
});

test("侧栏只编辑当前活跃引擎，折叠与切换不重复展示额度，连接状态独立", async () => {
  const { App } = await import("./app.tsx");
  const { live } = await import("./state.ts");
  live.value = { ok: true, retries: 0, retryInMs: 0 };
  const root = await mount(h(App, {}));
  const engine = () => root.querySelector(".nx-default-engine")?.textContent || "";
  const detail = () => root.querySelector(".nx-connection-detail")?.textContent;
  const choose = async (name: string) => {
    const tab = await until(() => [...document.querySelectorAll(".nx-etp-seg-btn")].find((el) => el.textContent === name));
    await click(tab);
    expect(engine()).toContain(name);
    expect(engine()).not.toContain("%");
  };
  await until(() => root.querySelector(".nx-sb-engine"));
  expect(engine()).toContain("当前活跃引擎");
  expect(engine()).toContain("AGY");
  const gear = await until(() => root.querySelector<HTMLElement>(".nx-settings-gear"));
  expect(gear.title).toContain("已连接");
  expect(detail()).toBeUndefined();
  expect(root.querySelector(".nx-connection")).toBeNull();
  await click(".nx-sb-engine");
  await choose("Codex");
  await choose("Claude");
  await click('[data-act="collapse-rail"]');
  expect(root.querySelector(".nx-slim-rail .nx-default-engine")?.textContent).toBe("Claude▾");
  await act(() => { live.value = { ok: false, retries: 1, retryInMs: 3000 }; });
  expect(detail()).toBe("断线 · 3 秒后重连");
  await click(".nx-rail-engine");
  await choose("Codex");
  await choose("自动");
});

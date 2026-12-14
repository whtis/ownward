// 轻量引擎菜单与侧栏低调短标 DOM 冒烟测试：
// 验证侧栏短标无冗长前缀、浮层无「取消/应用」按钮、模型不重复双列展示、点击即时生效。
import { beforeEach, expect, test } from "bun:test";
import { useDomHarness } from "../test/dom-harness.ts";

const { h, mount, click, until, calls } = useDomHarness({
  url: "http://127.0.0.1:4517/",
  lang: "zh-CN",
  cleanupEach: true,
  routes: {
    "/api/providers/catalog": {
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
  expect(carbonRow.textContent).not.toContain("gemini-4-carbon");
  expect(carbonRow.textContent).toContain("✓");

  const neonRow = [...pop.querySelectorAll(".nx-etp-model")].find((el) => el.textContent?.includes("Gemini 4 Neon")) as HTMLElement;
  await click(neonRow);
  const postCall = calls.find((c) => c.path === "/api/engine/active" && c.method === "POST");
  expect(postCall?.body).toEqual({ provider: "agy", model: "gemini-4-neon", effort: "high" });
  await until(() => !document.body.querySelector(".nx-etp-pop"));
});

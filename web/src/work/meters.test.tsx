import { describe, expect, test } from "bun:test";
import { useDomHarness } from "../../test/dom-harness.ts";

useDomHarness({ url: "http://127.0.0.1:4517/?tab=work" });

describe("ctxInfo 上下文窗口换算", () => {
  test("任意引擎只要回报真实 ctxWindow 即精准计算百分比与告警等级", async () => {
    const { ctxInfo } = await import("./meters.tsx");
    expect(ctxInfo({ ctxTokens: 180_000, ctxWindow: 1_048_576, backend: "agy", model: "gemini-4-neon" })).toEqual({
      text: "ctx 180k · 17%",
      tone: "",
      title: "上下文占用（窗口 1049k，超阈值会自动压缩）",
    });
    expect(ctxInfo({ ctxTokens: 150_000, ctxWindow: 200_000, backend: "codebuddy", model: "sonnet" })).toEqual({
      text: "ctx 150k · 75%",
      tone: "warn",
      title: "上下文占用（窗口 200k，超阈值会自动压缩）",
    });
    expect(ctxInfo({ ctxTokens: 250_000, ctxWindow: 272_000, backend: "claude", model: "codex/gpt-6.2-sol" })).toEqual({
      text: "ctx 250k · 92%",
      tone: "bad",
      title: "上下文占用（窗口 272k，超阈值会自动压缩）",
    });
  });

  test("未回报 ctxWindow 时：Claude 按模型兜底估算，其余引擎只展示绝对值不硬猜百分比", async () => {
    const { ctxInfo } = await import("./meters.tsx");
    expect(ctxInfo({ ctxTokens: 100_000, backend: "claude", model: "haiku" })).toEqual({
      text: "ctx 100k · 50%",
      tone: "",
      title: "上下文占用（窗口 200k，按模型估算，超阈值会自动压缩）",
    });
    expect(ctxInfo({ ctxTokens: 120_000, backend: "codex", model: "gpt-6.3-astra" })).toEqual({
      text: "ctx 120k",
      tone: "",
      title: "上下文占用（当前引擎未回报窗口大小）",
    });
    expect(ctxInfo({ ctxTokens: 0, backend: "agy" })).toBeNull();
  });
});

test("账号额度按当前引擎取真实窗口，缺值、越界或失败时不补零、不回退", async () => {
  const { quotaWindows } = await import("./quota-store.ts");
  const week = { label: "周", percent: 25 };
  const month = { label: "30天", percent: 0 };
  const data = { claude: { windows: [week] }, codex: { windows: [month] } };
  expect(quotaWindows(data, "codex")).toEqual([month]);
  expect(quotaWindows(data, "claude")).toEqual([week]);
  for (const provider of ["", "agy", "codebuddy", "pi"]) expect(quotaWindows(data, provider)).toEqual([]);
  for (const missing of [null, undefined, { ...data, codex: null }, { ...data, ok: false }]) {
    expect(quotaWindows(missing, "codex")).toEqual([]);
  }
  const invalid = [null, undefined, NaN, Infinity, "0", -1, 101].map(percent => ({ label: "5h", percent }));
  const windows = [...invalid, { label: " ", percent: 1 }, null, week];
  expect(quotaWindows({ codex: { windows } } as any, "codex")).toEqual([week]);
});

test("额度跳过过期、时间异常和非当前模型组，保留真实 0 和 100", async () => {
  const { agyGroup, quotaWindows } = await import("./quota-store.ts");
  const now = Date.parse("2026-12-27T00:00:00Z");
  const windows = [0, 100].map(percent => ({ label: "5h", percent }));
  const stale = ["2026-12-27T00:00:00Z", "bad"].map(resetsAt => ({ label: "周", percent: 42, resetsAt }));
  expect(quotaWindows({ codex: { windows: [...stale, ...windows] } }, "codex", now)).toEqual(windows);
  expect(["gemini-4-neon", "Claude Opus", "GPT-6", "geminix", ""].map(agyGroup)).toEqual(["Gemini", "Claude/GPT", "Claude/GPT", undefined, undefined]);
});

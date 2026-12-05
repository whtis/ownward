import { describe, expect, test } from "bun:test";
import { BUILTIN_PI_MODELS, currentPiCatalog, currentPiModel, parsePiModelsOutput, parsePiTokenCount, probePiCatalog, resetPiCatalogForTest } from "./pi-catalog.ts";

/** 本机 `pi --list-models`（v1.7.0, 2026-12-03）真实输出摘录：六列、2+ 空格对齐、表头同样六列 */
const REAL_OUTPUT = [
  "provider             model                                              context  max-out  thinking  images",
  "cc-switch-deep-seek  deepseek-flash                                     1M       384K     yes       no    ",
  "magpie               auto/auto                                          200K     24K      no        yes   ",
  "magpie               auto/claude-opus-5-5                               1M       128K     yes       yes   ",
  "magpie               auto/gpt-5.6-sol                                   1.1M     128K     yes       yes   ",
  "magpie               auto/glm-5.3                                       1.0M     131.1K   yes       yes   ",
  "studio-ollama       qwen3-coder                                        131K     32K      no        no    ",
].join("\n");

describe("pi 模型目录", () => {
  test("解析 --list-models：provider/model 拼成 --model 的 id，K/M 换算，thinking/images 布尔", () => {
    const models = parsePiModelsOutput(REAL_OUTPUT);
    expect(models).toHaveLength(6);         // 表头不是型号；六条数据行全部认出来
    expect(models[0]).toEqual({
      slug: "cc-switch-deep-seek/deepseek-flash", provider: "cc-switch-deep-seek", model: "deepseek-flash", displayName: "deepseek-flash",
      contextTokens: 1_000_000, maxOutputTokens: 384_000, thinking: true, images: false,
    });
    // 拼出来的 slug 必须能直接喂给 --model（实测 --model "magpie/auto/gpt-5.6-sol"）
    expect(models.find((m) => m.slug === "magpie/auto/gpt-5.6-sol")).toMatchObject({ contextTokens: 1_100_000, maxOutputTokens: 128_000, thinking: true });
    expect(models.find((m) => m.slug === "magpie/auto/auto")).toMatchObject({ contextTokens: 200_000, maxOutputTokens: 24_000, thinking: false, images: true });
    expect(models.find((m) => m.slug === "magpie/auto/glm-5.3")?.maxOutputTokens).toBe(131_100);
  });

  test("认不出的行整行跳过，绝不猜一个假型号", () => {
    const rows = [
      REAL_OUTPUT.split("\n")[0],                                    // 表头
      "provider1  model-a  1M  384K  yes  no  extra",                // 七列（多了列）
      "provider2  model-b  1M  384K",                                // 少了列
      "bad provider  model-c  1M  384K  yes  no",                    // provider 有空格 / 非法字符
      "-bad/provider  model 1M  384K  yes  no",                      // 以 - 开头（会变成 CLI 开关）
      "good  model-d  1M  384K  yes  no",
      "good  model-d  1M  384K  yes  no",                            // 重复 slug
      "",
    ].join("\n");
    expect(parsePiModelsOutput(rows).map((m) => m.slug)).toEqual(["good/model-d"]);
    expect(parsePiModelsOutput("")).toEqual([]);
  });

  test("token 计数：K/M 后缀与小数，认不出回 0", () => {
    expect(parsePiTokenCount("1M")).toBe(1_000_000);
    expect(parsePiTokenCount("1.0M")).toBe(1_000_000);
    expect(parsePiTokenCount("131.1K")).toBe(131_100);
    expect(parsePiTokenCount("1.1M")).toBe(1_100_000);
    expect(parsePiTokenCount("200K")).toBe(200_000);
    expect(parsePiTokenCount("1234")).toBe(1234);
    for (const bad of ["", "unknown", "-1M", "M"]) expect(parsePiTokenCount(bad)).toBe(0);
  });

  test("未开启就不探测 CLI（providers.pi.enabled 是 opt-in）", async () => {
    resetPiCatalogForTest();
    const catalog = await probePiCatalog(["definitely-not-a-cli-xyz"], { enabled: false });
    expect(catalog.source).toBe("disabled");
    expect(catalog.models).toBe(BUILTIN_PI_MODELS);
    expect(currentPiModel("magpie/auto/gpt-5.6-sol")).toMatchObject({ contextTokens: 1_100_000 });
  });

  test("开启后探测真实 CLI 输出；结果按 6h 缓存复用，破坏时回内置快照并写明原因", async () => {
    resetPiCatalogForTest();
    const print = (text: string) => [process.execPath, "-e", `process.stdout.write(${JSON.stringify(text)})`];
    const ok = await probePiCatalog(print(REAL_OUTPUT), { enabled: true, env: { ...process.env }, now: 1_000 });
    expect(ok.source).toBe("cli-models");
    expect(ok.models).toHaveLength(6);
    expect(currentPiCatalog()).toBe(ok);
    // 同 key 6h 内直接复用（不再起进程）
    const cached = await probePiCatalog(print(REAL_OUTPUT), { enabled: true, env: { ...process.env }, now: 1_060_000 });
    expect(cached).toBe(ok);
    // 过期后重新探测；这次 CLI 坏了 → 内置快照 + reason，永不抛
    const broken = await probePiCatalog([process.execPath, "-e", "process.exit(3)"], { enabled: true, env: { ...process.env }, now: 999_999_999 });
    expect(broken.source).toBe("builtin");
    expect(broken.models).toBe(BUILTIN_PI_MODELS);
    expect(broken.reason).toContain("退出码 3");
    resetPiCatalogForTest();
  });
});
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  currentPiCatalog,
  currentPiModel,
  isPiModelEffortPair,
  parsePiModelsOutput,
  parsePiTokenCount,
  probePiCatalog,
  readPiCliDefaults,
  resetPiCatalogCache,
} from "./pi-catalog.ts";

const SAMPLE_OUTPUT = [
  "provider         model                      context  max-out  thinking  images",
  "anthropic        claude-sonnet-4-5          1M       128K     yes       yes   ",
  "openai           gpt-5.6-sol                1.1M     128K     yes       yes   ",
  "openai           gpt-fast-nonthink          200K     24K      no        yes   ",
  "custom-gateway   route/model@256k           256K     64K      yes       no    ",
  "local-ollama     qwen3-coder                131.1K   32K      no        no    ",
].join("\n");

describe("pi 模型目录（CLI 实时拉取，无内置写死型号）", () => {
  test("解析 --list-models：provider/model 拼成 --model id，支持 @ 后缀与 K/M 换算", () => {
    const models = parsePiModelsOutput(SAMPLE_OUTPUT);
    expect(models).toHaveLength(5);
    expect(models[0]).toEqual({
      slug: "anthropic/claude-sonnet-4-5",
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      displayName: "claude-sonnet-4-5",
      contextTokens: 1_000_000,
      maxOutputTokens: 128_000,
      thinking: true,
      images: true,
    });
    expect(models.find((m) => m.slug === "openai/gpt-5.6-sol")).toMatchObject({ contextTokens: 1_100_000, thinking: true });
    expect(models.find((m) => m.slug === "custom-gateway/route/model@256k")).toMatchObject({ contextTokens: 256_000, images: false });
    expect(models.find((m) => m.slug === "local-ollama/qwen3-coder")).toMatchObject({ contextTokens: 131_100, thinking: false });
  });

  test("认不出的行整行跳过，绝不猜假型号", () => {
    const rows = [
      SAMPLE_OUTPUT.split("\n")[0],
      "provider1  model-a  1M  384K  yes  no  extra",
      "provider2  model-b  1M  384K",
      "bad provider  model-c  1M  384K  yes  no",
      "-bad/provider  model  1M  384K  yes  no",
      "good  model-d  1M  384K  yes  no",
      "good  model-d  1M  384K  yes  no",
      "",
    ].join("\n");
    expect(parsePiModelsOutput(rows).map((m) => m.slug)).toEqual(["good/model-d"]);
    expect(parsePiModelsOutput("")).toEqual([]);
  });

  test("token 计数：K/M/G 后缀与小数，认不出回 0", () => {
    expect(parsePiTokenCount("1M")).toBe(1_000_000);
    expect(parsePiTokenCount("1.0M")).toBe(1_000_000);
    expect(parsePiTokenCount("131.1K")).toBe(131_100);
    expect(parsePiTokenCount("1.1M")).toBe(1_100_000);
    expect(parsePiTokenCount("200K")).toBe(200_000);
    expect(parsePiTokenCount("1234")).toBe(1234);
    for (const bad of ["", "unknown", "-1M", "M"]) expect(parsePiTokenCount(bad)).toBe(0);
  });

  test("未开启不探测 CLI 且返回空型号表（绝不内置硬编码或私人代理型号）", async () => {
    resetPiCatalogCache();
    const catalog = await probePiCatalog(["definitely-not-a-cli-xyz"], { enabled: false });
    expect(catalog.source).toBe("disabled");
    expect(catalog.models).toEqual([]);
    expect(currentPiModel("anthropic/claude-sonnet-4-5")).toBeUndefined();
  });

  test("开启后探测真实 CLI 输出；6h 缓存复用，force 重探，失败返回 unavailable 空表", async () => {
    resetPiCatalogCache();
    const print = (text: string) => [process.execPath, "-e", `process.stdout.write(${JSON.stringify(text)})`];
    const ok = await probePiCatalog(print(SAMPLE_OUTPUT), { enabled: true, env: { ...process.env }, now: 1_000 });
    expect(ok.source).toBe("cli-models");
    expect(ok.models).toHaveLength(5);
    expect(currentPiCatalog()).toBe(ok);
    const cached = await probePiCatalog(print(SAMPLE_OUTPUT), { enabled: true, env: { ...process.env }, now: 1_060_000 });
    expect(cached).toBe(ok);
    const broken = await probePiCatalog([process.execPath, "-e", "process.exit(3)"], { enabled: true, env: { ...process.env }, now: 999_999_999 });
    expect(broken.source).toBe("unavailable");
    expect(broken.models).toEqual([]);
    expect(broken.reason).toContain("退出码 3");
    resetPiCatalogCache();
  });

  test("isPiModelEffortPair：省略 model 时同样校验 effort，且 thinking=false 型号仅允许 off", () => {
    const cat = { source: "cli-models" as const, models: parsePiModelsOutput(SAMPLE_OUTPUT) };
    expect(isPiModelEffortPair(undefined, "high", cat)).toBe(true);
    expect(isPiModelEffortPair(undefined, "ultra", cat)).toBe(false);
    expect(isPiModelEffortPair("openai/gpt-5.6-sol", "xhigh", cat)).toBe(true);
    expect(isPiModelEffortPair("openai/gpt-fast-nonthink", "off", cat)).toBe(true);
    expect(isPiModelEffortPair("openai/gpt-fast-nonthink", "high", cat)).toBe(false);
    expect(isPiModelEffortPair("openai/gpt-fast-nonthink", undefined, cat)).toBe(true);
  });

  test("readPiCliDefaults 解析 settings.json 的默认 provider/model/thinkingLevel", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-defaults-"));
    try {
      const file = join(dir, "settings.json");
      writeFileSync(file, JSON.stringify({ defaultProvider: "anthropic", defaultModel: "claude-sonnet-4-5", defaultThinkingLevel: "high" }));
      expect(readPiCliDefaults({}, file)).toEqual({ model: "anthropic/claude-sonnet-4-5", effort: "high" });
      writeFileSync(file, JSON.stringify({ defaultModel: "openai/gpt-5.6-sol", defaultThinkingLevel: "bogus" }));
      expect(readPiCliDefaults({}, file)).toEqual({ model: "openai/gpt-5.6-sol" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

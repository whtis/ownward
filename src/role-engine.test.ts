// 批 2「模型无关」单测：roleEngineOf 是唯一解析入口，负责把角色里的中性字段
// （或调用方给的全局默认）解析成 Kernel 的 providerId / model / effort。
// 锁死四件事：旧角色缺省回退与改动前一致、三家合法值通过、非法组合给清晰错误、
// codex 的型号/深度表确实走 session-options.ts（而不是在角色层另写一份）。
import { describe, expect, test } from "bun:test";
import { ROLE_ENGINES, configuredRoleEngine, roleEngineOf } from "./role-engine.ts";
import { CLAUDE_EFFORTS, CODEBUDDY_EFFORTS, CODEX_EFFORTS, codexEffortsForModel } from "./session-options.ts";

describe("roleEngineOf（批 2 模型无关·单一解析入口）", () => {
  // ① 旧 role.json 没有 engine/model/effort：默认 spec 必须与改动前写死值完全一致。
  test("旧角色（无三字段）：providerId 默认 claude，model 沿用调用点原值", () => {
    // role-main / org-main 的 fallback：model 传各自原值（sonnet / opus）
    expect(roleEngineOf(null, { model: "sonnet" })).toEqual({ providerId: "claude", model: "sonnet" });
    expect(roleEngineOf({}, { model: "opus" })).toEqual({ providerId: "claude", model: "opus" });
    expect(roleEngineOf(undefined)).toEqual({ providerId: "claude" });
    // dispatch 无角色时的默认：fallback 是既有解析值，逐字回传（连 codex 默认也不改写）
    const codexEffort = codexEffortsForModel("gpt-5.6-sol")?.[0] ?? "low";
    expect(roleEngineOf(null, { providerId: "codex", model: "gpt-5.6-sol", effort: codexEffort }))
      .toEqual({ providerId: "codex", model: "gpt-5.6-sol", effort: codexEffort });
  });

  // ② 三个 engine 各自的合法 model/effort 都通过校验（ROLE_ENGINES 是中性取值域）
  test("claude / codex / codebuddy 三家合法 model/effort 通过校验", () => {
    const codexEffort = codexEffortsForModel("gpt-5.6-sol")?.[0] ?? "low";
    expect(roleEngineOf({ engine: "claude", model: "sonnet", effort: "high" }))
      .toEqual({ providerId: "claude", model: "sonnet", effort: "high" });
    expect(roleEngineOf({ engine: "codex", model: "gpt-5.6-sol", effort: codexEffort }))
      .toEqual({ providerId: "codex", model: "gpt-5.6-sol", effort: codexEffort });
    expect(roleEngineOf({ engine: "codebuddy", model: "opus", effort: "minimal" }))
      .toEqual({ providerId: "codebuddy", model: "opus", effort: "minimal" });
    expect(roleEngineOf({ engine: "agy", model: "gemini-4-carbon", effort: "medium" }))
      .toEqual({ providerId: "agy", model: "gemini-4-carbon", effort: "medium" });
    expect(roleEngineOf({ engine: "pi", model: "demo/model-alpha", effort: "off" }))
      .toEqual({ providerId: "pi", model: "demo/model-alpha", effort: "off" });
    expect(ROLE_ENGINES).toEqual(["claude", "codex", "codebuddy", "agy", "pi"]);
  });

  // ③ 非法值必须抛清晰错误，不能静默吞掉（写入侧 roles.ts 会把它转成 Fail，见 roles.test.ts）
  test("非法 model / effort / engine 抛清晰错误，不静默吞掉", () => {
    expect(() => roleEngineOf({ engine: "claude", model: "bad model!" })).toThrow("model 非法");
    expect(() => roleEngineOf({ engine: "claude", model: "sonnet", effort: "nonsense" })).toThrow("claude effort 非法");
    expect(() => roleEngineOf({ engine: "gemini" })).toThrow("未知 engine");
  });

  // ④ codex 的 effort / 型号-深度表按 session-options.ts 走，不是另写一份、也不是 claude 表。
  test("codex：effort 与型号-深度组合都走 session-options 的 codex 表", () => {
    // minimal 是 codebuddy 专属档：codebuddy 收、claude 与 codex 都拒 —— 三家各自用对应的表
    expect(roleEngineOf({ engine: "codebuddy", effort: "minimal" }).effort).toBe("minimal");
    expect(() => roleEngineOf({ engine: "claude", effort: "minimal" })).toThrow("claude effort 非法");
    expect(() => roleEngineOf({ engine: "codex", effort: "minimal" })).toThrow("codex effort 非法");
    expect(() => roleEngineOf({ engine: "agy", effort: "minimal" })).toThrow("agy effort 非法");
    expect(() => roleEngineOf({ engine: "pi", effort: "ultra" })).toThrow("pi effort 非法");
    expect(roleEngineOf({ engine: "pi", effort: "minimal" }).effort).toBe("minimal");
    expect(roleEngineOf({ engine: "pi", effort: "off" }).effort).toBe("off");
    expect(CODEBUDDY_EFFORTS).toContain("minimal");
    expect(CLAUDE_EFFORTS).not.toContain("minimal");
    expect(CODEX_EFFORTS).not.toContain("minimal");
    // 型号/深度组合也交给 session-options：未知型号 + 给了 effort → 组合非法（不是 effort 非法）
    expect(() => roleEngineOf({ engine: "codex", model: "not-a-real-model", effort: "low" }))
      .toThrow("codex model/effort 组合非法");
  });
});

test("configured defaults select Codex without inheriting Claude main-session models", () => {
  expect(configuredRoleEngine(null, { provider: "codex" }, { model: "opus" })).toEqual({ providerId: "codex" });
  expect(configuredRoleEngine({}, { provider: "codex", model: "gpt-5.6-sol", effort: "high" }, { model: "sonnet" }))
    .toEqual({ providerId: "codex", model: "gpt-5.6-sol", effort: "high" });
  expect(configuredRoleEngine({}, {}, { model: "sonnet" })).toEqual({ providerId: "claude", model: "sonnet" });
});

test("explicit role settings win and do not inherit another provider's global model/effort", () => {
  const defaults = { provider: "codex", model: "gpt-5.6-sol", effort: "high" };
  expect(configuredRoleEngine({ engine: "claude" }, defaults, { model: "sonnet" })).toEqual({ providerId: "claude", model: "sonnet" });
  expect(configuredRoleEngine({ engine: "claude", model: "opus", effort: "low" }, defaults))
    .toEqual({ providerId: "claude", model: "opus", effort: "low" });
  expect(configuredRoleEngine({ engine: "codex" }, { provider: "claude", model: "opus", effort: "max" }, { model: "sonnet" }))
    .toEqual({ providerId: "codex" });
});

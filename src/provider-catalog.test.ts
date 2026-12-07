import { describe, expect, test } from "bun:test";
import { CLAUDE_CAPABILITY, CODEBUDDY_CAPABILITY, PI_CAPABILITY } from "./provider-catalog.ts";

describe("provider catalog capability defaults", () => {
  test("静态能力元信息不硬编码猜测 medium 档位", () => {
    expect(CLAUDE_CAPABILITY.handoffEffort).toBe("");
    expect(CODEBUDDY_CAPABILITY.handoffEffort).toBe("");
    expect(PI_CAPABILITY.handoffEffort).toBe("");
  });
});

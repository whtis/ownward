// 评审第 12 条核查：Kernel 把审批的 remember（session / global）透传进 Runner 协议，Provider 侧必须不把它变成 CLI 的「总是允许」——
// 记住只由 Kernel 规则表负责（高危只到本任务、复合命令每段都要命中、策略问人是硬门，CLI 自己记了这些就全失效）
import { describe, expect, test } from "bun:test";
import { claudeApprovalResponse, parseClaudeApprovalInput } from "./protocol.ts";

describe("Claude 审批答复不带任何权限更新", () => {
  test("remember=global / session 时，control_response 里只有 behavior / updatedInput / message", () => {
    for (const remember of ["global", "session", null] as const) {
      const parsed = parseClaudeApprovalInput(JSON.stringify({ targetRunId: "r", response: "allow", remember }));
      const response = claudeApprovalResponse(parsed, { command: "ls" });
      expect(response).toEqual({ behavior: "allow", updatedInput: { command: "ls" } });
      expect(JSON.stringify(response)).not.toMatch(/updatedPermissions|permission|remember|addRules|destination/i);
    }
    expect(claudeApprovalResponse(parseClaudeApprovalInput(JSON.stringify({ targetRunId: "r", response: "deny", remember: "global" })), {})).toEqual({ behavior: "deny", message: "用户拒绝" });
  });
});

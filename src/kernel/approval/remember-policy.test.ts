import { describe, expect, test } from "bun:test";
import { foldDecisions, rememberLimitOf, validateDecide, withRememberLimit, type Decision } from "./decision.ts";

const pending = (policy: Decision["policy"]): Decision => ({
  id: "task:req", taskId: "task", sessionId: "session", requestId: "req", runId: "run", origin: "runner", kind: "bash",
  subject: { toolName: "Bash", command: `python3 -c 'from dotenv import dotenv_values; e=dotenv_values(".env")'`, brief: "加载数据库凭据" },
  policy, state: "pending", requestedAt: "2026-11-20T03:17:21.152Z", rememberLimit: "any", risky: false,
});

describe("策略人工门不生成无效的记住授权", () => {
  for (const verdict of ["ask", "deny"] as const) {
    test(`${verdict}：派生字段和旧记录都禁记住，不能信任旧 any`, () => {
      const d = pending({ verdict, why: "碰到凭据" });
      expect(rememberLimitOf(d)).toBe("none");
      expect(withRememberLimit(d).rememberLimit).toBe("none");
      const { decisions } = foldDecisions([JSON.stringify(d)]);
      expect(decisions.get(d.id)?.rememberLimit).toBe("none");
      for (const remember of ["session", "window", "global"]) {
        expect(() => validateDecide(d, { choice: "allow", remember })).toThrow(expect.objectContaining({ code: "DECISION_REMEMBER_TOO_BROAD", status: 400 }));
      }
      expect(validateDecide(d, { choice: "allow" })).toMatchObject({ response: { allow: true }, remember: null, ruleKey: null });
    });
  }
  test("没有策略判断：原本可记的三档继续生效", () => {
    const d = pending(null);
    expect(rememberLimitOf(d)).toBe("any");
    for (const remember of ["session", "window", "global"]) {
      expect(validateDecide(d, { choice: "allow", remember })).toMatchObject({ remember, ruleKey: { pattern: "python3" } });
    }
  });
});

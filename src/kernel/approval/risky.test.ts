// Decision 派生字段 risky（W8 E 线实测补的）：一处算、三端读——桌面坞高危芯片与手机胶囊条一键批准不能各算各的
import { describe, expect, test } from "bun:test";
import { riskyOf, withRememberLimit, type DecisionInput } from "./decision.ts";

const bash = (command: string, verdict: "ask" | "allow" = "ask"): DecisionInput => ({
  id: "t:r", taskId: "t", sessionId: "t", requestId: "r", runId: "run", kind: "bash", state: "pending", requestedAt: "2026-11-05T08:00:00.000Z",
  subject: { toolName: "Bash", command, brief: `Bash: ${command}` }, policy: { verdict, why: "test" },
} as DecisionInput);

describe("riskyOf", () => {
  test("推受保护分支：策略人工门不能记住，且 risky=true（风险键表命中）", () => {
    const d = withRememberLimit(bash("git add README.md && git commit -q -m 'x' && git log --oneline -1 && git push origin HEAD:master 2>&1"));
    expect(d.rememberLimit).toBe("none");
    expect(d.risky).toBe(true);
  });
  test("高危（只能记到本任务）一定 risky", () => {
    const d = withRememberLimit({ ...bash("ls && rm -rf /tmp/x"), policy: null });
    expect(d.rememberLimit).toBe("session");
    expect(d.risky).toBe(true);
  });
  test("普通命令 / 策略本来就放行 / 提问 / 拍板：不高危", () => {
    expect(withRememberLimit(bash("bun test")).risky).toBe(false);
    expect(withRememberLimit(bash("git push origin HEAD", "allow")).risky).toBe(true); // 放行了也如实标：卡片 / 审计照样写高危
    expect(riskyOf({ kind: "question", subject: { toolName: "AskUserQuestion", brief: "?" }, policy: null } as any)).toBe(false);
    expect(riskyOf({ kind: "signoff", subject: { toolName: "signoff", brief: "上线？" }, policy: null } as any)).toBe(false);
  });
  test("夹具自带 risky 时尊重夹具；没带就算", () => {
    expect(withRememberLimit({ ...bash("bun test"), risky: true } as DecisionInput).risky).toBe(true);
    expect(withRememberLimit(bash("sudo ls")).risky).toBe(true);
  });
});

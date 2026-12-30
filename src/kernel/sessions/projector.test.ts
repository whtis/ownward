// 投影层「控制台内容完整性」专测：message-completed/provider-notice/session-updated 的
// 完整展开。回归背景：原投影只取 body.text，thinking/工具行/工具报错/codex 命令执行/
// 限流提示全被丢——「web 会话比终端少内容」的根源。
import { describe, expect, test } from "bun:test";
import { tmpdir } from "os";
import { join } from "path";
import { RunnerAgentStateProjector, toolBrief } from "./runner-consumer.ts";

const session: any = { id: "s1", providerId: "claude", control: "ownward" };
function project(events: { type: string; body?: unknown; commandKind?: string; reason?: string; commandId?: string; exitCode?: number }[], providerId = "claude") {
  const payloads = new Map<string, unknown>();
  const p = new RunnerAgentStateProjector({ ...session, providerId } as any, (e: any) => payloads.get(e.eventId), () => ({ kind: "start-run" }) as any);
  events.forEach((e, i) => {
    const eventId = `e${i}`;
    if (e.body !== undefined) payloads.set(eventId, e.body);
    p.apply({ eventId, sequence: i + 1, type: e.type, at: new Date(Date.parse("2026-08-20T00:00:00.000Z") + i * 1_000).toISOString(), commandId: e.commandId ?? "c1", runId: "r1", sessionId: "s1", providerId, ...(e.body !== undefined ? { payloadRef: `payloads/${"0".repeat(64)}.blob` } : {}), ...(e.reason ? { reason: e.reason } : {}), ...(e.exitCode !== undefined ? { exitCode: e.exitCode } : {}) } as any);
  });
  return p.state();
}

describe("RunnerAgentStateProjector 消息展开", () => {
  test("assistant 帧展开 thinking + 正文 + 工具行（legacy push 形状）", () => {
    const s = project([{ type: "message-completed", body: { role: "assistant", text: "结论", thinking: ["先想一下"], tools: [{ id: "t1", name: "Bash", input: { command: "ls -la" } }] } }]);
    expect(s.messages.map((m: any) => m.role)).toEqual(["thinking", "assistant", "tool"]);
    expect(s.messages[2]).toMatchObject({ name: "Bash", text: "ls -la" });
  });

  test("纯工具轮（text 为空）不再整条消失", () => {
    const s = project([{ type: "message-completed", body: { role: "assistant", text: "", thinking: [], tools: [{ id: "t1", name: "Read", input: { file_path: "/a/b.ts" } }] } }]);
    expect(s.messages).toHaveLength(1);
    expect(s.messages[0]).toMatchObject({ role: "tool", name: "Read" });
  });

  test("工具报错 payload（无 text 字段）透出为 ⚠️ 出错", () => {
    const s = project([{ type: "message-completed", body: { role: "tool", error: true, content: ["boom: exit 1"] } }]);
    expect(s.messages[0]).toMatchObject({ role: "tool", name: "⚠️ 出错", text: "boom: exit 1" });
  });

  test("工具报错保留归一化图片 URL，纯图错误也可见且非法 URL 被滤", () => {
    const image = "/api/agent-image/s1/aaaaaaaaaaaaaaaa.png";
    const mixed = project([{ type: "message-completed", body: { role: "tool", error: true, content: [[{ type: "text", text: "boom" }, { type: "image", url: image }, { type: "image", url: "https://evil.example/x.png" }]] } }]);
    expect(mixed.messages[0]).toMatchObject({ role: "tool", name: "⚠️ 出错", text: "boom", images: [image] });
    const only = project([{ type: "message-completed", body: { role: "tool", error: true, content: [[{ type: "image", url: image }]] } }]);
    expect(only.messages[0]).toMatchObject({ role: "tool", name: "⚠️ 出错", text: "🖼 图片 ×1", images: [image] });
  });

  test("成功工具结果（tool-result payload）逐条展开并带名字", () => {
    const s = project([{ type: "message-completed", body: { role: "tool-result", results: [{ name: "Bash", content: "total 8\ndrwxr-xr-x" }] } }]);
    expect(s.messages[0]).toMatchObject({ role: "tool", name: "↳ Bash" });
    expect(s.messages[0].text).toContain("total 8");
  });

  test("等后台汇报：background_waiting 置位；后台 notice / usage 不清，正文或收尾才清（看门狗据此不误打断）", () => {
    const wait = { type: "provider-notice", body: { category: "background_waiting", message: "还有 2 个后台任务在跑" } };
    const started = { type: "started" };
    expect((project([started, wait]) as any).awaitingBackground).toBe(true);
    expect((project([started, wait, { type: "provider-notice", body: { category: "background_task", message: "后台任务 a → completed：x" } }, { type: "usage", body: { inputTokens: 1 } }]) as any).awaitingBackground).toBe(true);
    expect((project([started, wait, { type: "message-completed", body: { role: "assistant", text: "汇报来了" } }]) as any).awaitingBackground).toBeUndefined();
    expect((project([started, wait, { type: "completed" }]) as any).awaitingBackground).toBeUndefined();
    expect((project([started]) as any).awaitingBackground).toBeUndefined();
  });

  test("provider-notice 透出：限流/压缩中/压缩失败", () => {
    const s = project([
      { type: "provider-notice", body: { category: "rate_limited", message: "hit limit" } },
      { type: "provider-notice", body: { category: "compacting" } },
      { type: "provider-notice", body: { category: "compact_failed", error: "no" } },
    ]);
    expect(s.messages.map((m: any) => m.text)).toEqual(["⚠️ 撞到限流：hit limit", "⏳ 正在压缩上下文（/compact）…", "⚠️ 压缩失败：no"]);
    expect(s.messages[0]).toMatchObject({ role: "system", name: "error" });
  });

  test("provider-notice 相同或包含关系的连续系统消息自动去重（仅限同轮 commandId，跨轮绝不吞掉后续轮报错）", () => {
    const s = project([
      { type: "provider-notice", commandId: "c1", body: { category: "rate_limited", message: "You've hit your session limit" } },
      { type: "provider-notice", commandId: "c1", body: { category: "api_error", result: "You've hit your session limit" } },
    ]);
    expect(s.messages).toHaveLength(1);
    expect(s.messages[0].text).toBe("⚠️ 撞到限流：You've hit your session limit");

    // 2026-12-14 实撞回归：连续三轮因 cwd 不存在在启动前秒挂（用户消息尚未合并进 messages），
    // 每轮各自的 provider-notice 必须独立保留，不能被上一轮的同类系统报错跨轮去重吞掉
    const multi = project([
      { type: "dispatching", commandId: "c1" },
      { type: "provider-notice", commandId: "c1", body: { category: "run_rejected", reason: "provider_input_invalid", message: "Antigravity cwd 不存在或不是目录" } },
      { type: "failed", commandId: "c1", reason: "provider_input_invalid" },
      { type: "dispatching", commandId: "c2" },
      { type: "provider-notice", commandId: "c2", body: { category: "run_rejected", reason: "provider_input_invalid", message: "Antigravity cwd 不存在或不是目录" } },
      { type: "failed", commandId: "c2", reason: "provider_input_invalid" },
      { type: "dispatching", commandId: "c3" },
      { type: "provider-notice", commandId: "c3", body: { category: "run_rejected", reason: "provider_input_invalid", message: "Antigravity cwd 不存在或不是目录" } },
      { type: "failed", commandId: "c3", reason: "provider_input_invalid" },
    ], "agy");
    expect(multi.messages).toHaveLength(3);
    expect(multi.messages.every((m: any) => m.role === "system" && m.name === "error" && m.text.includes("Antigravity cwd 不存在或不是目录"))).toBe(true);
    expect(multi.turnEnds).toHaveLength(3);
  });

  test("session-updated 带出 commands/model；request 级 usage 带出 ctxTokens（turn 级不覆盖）", () => {
    const s = project([
      { type: "session-updated", body: { nativeRef: "n1", model: "claude-fable-5", commands: ["compact", "clear"] } },
      { type: "usage", body: { scope: "request", inputTokens: 1200, outputTokens: 5, contextTokens: 1200 } },
      { type: "usage", body: { scope: "turn", inputTokens: 99999, outputTokens: 50, contextTokens: 99999, contextWindow: 1_000_000 } },
    ]);
    expect(s.commands).toEqual(["compact", "clear"]);
    expect(s.model).toBe("claude-fable-5");
    expect(s.ctxTokens).toBe(1200);
    // 窗口大小只有 turn 级 usage（result 帧 modelUsage）才带；前端拿它换算 ctx%，不再按 200k 猜
    expect(s.ctxWindow).toBe(1_000_000);
  });

  test("request 级 0 用量不抹平已观测 ctxTokens；压缩成功或 /new 切换 nativeRef 后清零旧观测", () => {
    const s1 = project([
      { type: "usage", body: { scope: "request", inputTokens: 0, outputTokens: 0, contextTokens: 0 } },
      { type: "usage", body: { scope: "request", inputTokens: 180_000, outputTokens: 20, contextTokens: 180_000 } },
      { type: "usage", body: { scope: "request", inputTokens: 0, outputTokens: 0, contextTokens: 0 } },
    ]);
    expect(s1.ctxTokens).toBe(180_000);
    // 后续更小的真实正值允许正常下调（例如压缩后下一轮）
    const s2 = project([
      { type: "usage", body: { scope: "request", contextTokens: 240_000 } },
      { type: "provider-notice", body: { category: "compact_ok" } },
    ]);
    expect(s2.ctxTokens).toBeUndefined();
    const s3 = project([
      { type: "session-updated", body: { nativeRef: "n1" } },
      { type: "usage", body: { scope: "request", contextTokens: 240_000 } },
      { type: "session-updated", body: { nativeRef: null } },
    ]);
    expect(s3.ctxTokens).toBeUndefined();
  });

  test("turn 级 usage 不带 contextWindow（旧 CLI）时 state 不出 ctxWindow 键，前端退回按模型估算", () => {
    const s = project([{ type: "usage", body: { scope: "turn", inputTokens: 10, outputTokens: 1, contextTokens: 10 } }]);
    expect("ctxWindow" in s).toBe(false);
  });

  test("tokens 出 legacy 别名：turn 级累计 input/output/total（web token pill 与安卓面板都读旧键）", () => {
    const s = project([
      { type: "usage", body: { scope: "turn", inputTokens: 100, outputTokens: 20 } },
      { type: "usage", body: { scope: "turn", inputTokens: 50, outputTokens: 5 } },
    ]);
    expect(s.tokens).toMatchObject({ input: 150, output: 25, total: 175 });
  });

  test("usage 的新字段（模型 / 缓存拆分 / 费用 / models 数组）不进 tokens：那是统计台账读 journal 用的，会话状态只留老键", () => {
    const s = project([{ type: "usage", body: { scope: "turn", inputTokens: 9, outputTokens: 1, contextTokens: 9, contextWindow: 1_000_000, directInputTokens: 3, cacheReadTokens: 2, cacheCreateTokens: 4, model: "m", costUsd: 0.05, durationMs: 1, durationApiMs: 1, numTurns: 1, models: [{ model: "m", inputTokens: 3, cacheReadTokens: 2, cacheCreateTokens: 4, outputTokens: 1, costUsd: 0.05 }] } }]);
    expect(s.tokens).toEqual({ scope: "turn", inputTokens: 9, outputTokens: 1, contextTokens: 9, contextWindow: 1_000_000, input: 9, output: 1, total: 10 });
  });

  test("审批卡兼容投影：question 重建 legacy 形状（toolName/brief/input.questions），tool 补 brief", () => {
    const s = project([
      { type: "approval-requested", body: { kind: "question", question: "走哪边？", options: ["左", "右"] } },
      { type: "approval-requested", body: { kind: "tool", toolName: "Bash", input: { command: "git push" } } },
    ]);
    const [q, t] = s.pending as any[];
    expect(q).toMatchObject({ kind: "question", toolName: "AskUserQuestion", question: "走哪边？" });
    expect(q.brief).toContain("走哪边？");
    expect(q.input.questions[0].options).toEqual([{ label: "左" }, { label: "右" }]);
    expect(t).toMatchObject({ toolName: "Bash", brief: "Bash: git push" });
    // 卡片要能说清「总是」记住的是哪一类：提问不记
    expect(t.remember).toEqual({ kind: "bash", pattern: "git push", risky: true });
    expect(q.remember).toBeUndefined();
  });

  test("codex 命令执行/文件改动/搜索/思考/计划全部投影", () => {
    const s = project([
      { type: "message-completed", body: { role: "tool", type: "command_execution", item: { command: "bun test", aggregated_output: "3 pass", exit_code: 0 } } },
      { type: "message-completed", body: { role: "tool", type: "file_change", item: { changes: [{ kind: "edit", path: "src/a.ts" }] } } },
      { type: "message-completed", body: { role: "tool", type: "web_search", item: { query: "bun docs" } } },
      { type: "message-completed", body: { role: "thinking", type: "reasoning", item: { text: "想一下" } } },
      { type: "message-completed", body: { role: "plan", type: "todo_list", item: { items: [{ text: "步骤一", completed: false }] } } },
    ], "codex");
    // bun test 是验证类命令：$ 行后面紧跟一条带结论的「验证」（汇报卡用）
    expect(s.messages.map((m: any) => [m.role, m.name ?? ""])).toEqual([["tool", "$"], ["tool", "验证"], ["tool", "✎ 文件"], ["tool", "🔎 搜索"], ["thinking", ""]]);
    expect(s.messages[1].verify).toEqual({ label: "bun test", scope: "bun test", ok: true, trust: "exit" });
    expect(s.messages[0].text).toBe("bun test\n3 pass");
    expect(s.plan).toEqual([{ text: "步骤一", status: "pending" }]);  // 归一化成 legacy {text,status}
  });

  test("验证结论只来自结构化退出状态：Claude 适配层配好的 verification 原样投影；codex 按 exit_code，管道吞掉的不下结论", () => {
    const c = project([{ type: "message-completed", body: { role: "verification", results: [
      { label: "bun test", scope: "bun test $PWD/src/a.test.ts", command: "bun test $PWD/src/a.test.ts", trust: "exit", ok: false },
      { label: "verify.sh", scope: "./verify.sh", command: "./verify.sh 2>&1 | tail", trust: "none", ok: null },
      { label: "tsc --noEmit", command: "bunx tsc --noEmit", trust: "exit", ok: true },   // 没带 scope（旧 Runner）：用 label 兜
      { command: "缺 label 的丢掉" },
    ] } }]);
    expect(c.messages.map((m: any) => [m.name, m.text, m.verify])).toEqual([
      ["验证", "bun test $PWD/src/a.test.ts", { label: "bun test", scope: "bun test $PWD/src/a.test.ts", ok: false, trust: "exit" }],
      ["验证", "./verify.sh 2>&1 | tail", { label: "verify.sh", scope: "./verify.sh", ok: null, trust: "none" }],
      ["验证", "bunx tsc --noEmit", { label: "tsc --noEmit", scope: "tsc --noEmit", ok: true, trust: "exit" }],
    ]);
    const x = project([
      { type: "message-completed", body: { role: "tool", type: "command_execution", item: { command: "pytest -q", aggregated_output: "1 failed", exit_code: 1 } } },
      { type: "message-completed", body: { role: "tool", type: "command_execution", item: { command: "go test ./... | tee out.log", aggregated_output: "", exit_code: 0 } } },
      { type: "message-completed", body: { role: "tool", type: "command_execution", item: { command: "ls", aggregated_output: "a", exit_code: 0 } } },
      // codex 的命令都包一层 shell：拆开认里面那段；只是读脚本的不算跑过
      { type: "message-completed", body: { role: "tool", type: "command_execution", item: { command: "/bin/zsh -lc 'cd /w && bun test src/a.test.ts'", aggregated_output: "", exit_code: 0 } } },
      { type: "message-completed", body: { role: "tool", type: "command_execution", item: { command: "/bin/zsh -lc 'sed -n 1,40p verify.sh'", aggregated_output: "", exit_code: 0 } } },
    ], "codex");
    expect(x.messages.filter((m: any) => m.verify).map((m: any) => m.verify)).toEqual([
      { label: "pytest", scope: "pytest -q", ok: false, trust: "exit" }, { label: "go test", scope: "go test ./...", ok: null, trust: "none" },
      { label: "bun test", scope: "bun test src/a.test.ts", ok: true, trust: "exit" },
    ]);
  });

  test("codex 非零退出码标注 (exit N)", () => {
    const s = project([{ type: "message-completed", body: { role: "tool", type: "command_execution", item: { command: "false", aggregated_output: "", exit_code: 1 } } }], "codex");
    expect(s.messages[0].text).toBe("false\n(exit 1)");
  });

  test("Codex 历史任务卡移除 stdin 启动提示，保留两次独立失败和 MCP 返回的拒绝原因", () => {
    const s = project([
      { type: "message-completed", body: { role: "tool", type: "command_execution", item: { id: "item_6", command: "ls missing", exit_code: 1 } } },
      { type: "message-completed", body: { role: "tool", type: "mcp_tool_call", item: {
        id: "item_10", server: "ownward", tool: "shift_update", status: "failed", error: null,
        result: { content: [{ type: "text", text: "找不到属于当前角色的 Shift" }] },
      } } },
      { type: "provider-notice", body: { category: "provider_warning", source: "stderr", message: "Reading additional input from stdin. Close stdin to start the turn." } },
      { type: "completed" },
    ], "codex");
    expect(s.messages).toMatchObject([
      { role: "tool", callId: "item_6", outcome: "error", exitCode: 1 },
      { role: "tool", callId: "item_10", outcome: "error", text: "找不到属于当前角色的 Shift" },
    ]);
    expect(s.turnEnds[0].type).toBe("completed");
  });

  test("仅忽略 Codex stderr 的完整提示行，保留同名结构化警告、近似诊断及真实退出码", () => {
    const hint = "Reading additional input from stdin. Close stdin to start the turn.";
    const warning = (message: string) => ({ type: "provider-notice", body: { category: "provider_warning", source: "stderr", message } });
    const mixed = project([warning(`first\r\n${hint}\r\nlast`)], "codex");
    expect(mixed.messages[0].text).toEndWith("first last");
    expect(project([warning(`${hint} Unexpected EOF`)], "codex").messages[0].text).toContain(hint);
    expect(project([warning(hint)], "claude").messages).toHaveLength(1);
    expect(project([{ type: "provider-notice", body: { category: "provider_warning", message: hint } }], "codex").messages).toHaveLength(1);
    const failed = project([
      { type: "provider-notice", body: { category: "stderr", source: "stderr", tail: hint + "\n" } },
      { type: "failed", reason: "provider_exit", exitCode: 143 },
    ], "codex");
    expect(failed.messages).toHaveLength(1);
    expect(failed.messages[0].text).toContain("provider_exit（exit 143）");
  });

  test("Codex 成功轮只移除 stderr 的模型目录刷新超时整行，保留其他警告和失败诊断", () => {
    const timeout = "ERROR codex_models_manager::manager: failed to refresh available models: request timed out";
    const line = "2026-12-29T13:48:30.824334Z " + timeout;
    const warning = (message: string) => ({ type: "provider-notice", body: { category: "provider_warning", source: "stderr", message } });
    const done = { type: "completed" };
    expect(project([warning(line), done], "codex").messages).toEqual([]);
    const mixed = project([warning(`first\r\n${line}\r\n${timeout}\nlast`), done], "codex");
    expect(mixed.messages).toHaveLength(1);
    expect(mixed.messages[0].text).toEndWith("first last");
    for (const other of [line + " after retry", line.replace("manager:", "other:"), "ERROR request timed out", "Warning: " + timeout]) {
      expect(project([warning(other), done], "codex").messages[0].text).toContain(other);
    }
    expect(project([warning(line), done], "claude").messages[0].text).toContain(line);
    expect(project([{ type: "provider-notice", body: { category: "provider_warning", message: line } }, done], "codex").messages[0].text).toContain(line);
    const failed = project([
      { type: "provider-notice", body: { category: "stderr", source: "stderr", tail: line } },
      { type: "failed", reason: "provider_exit" },
    ], "codex");
    expect(failed.messages[0].name).toBe("error");
    expect(failed.messages[0].text).toContain(line);
  });

  test("codex MCP 图文结果按原顺序投影，图片独立成行避免被工具折叠", () => {
    const image = "/api/agent-image/s1/aaaaaaaaaaaaaaaa.png";
    const s = project([{ type: "message-completed", body: { role: "tool", type: "mcp_tool_call", item: {
      server: "image-server", tool: "render", result: { content: [
        { type: "text", text: "before" }, { type: "image", mimeType: "image/png", url: image }, { type: "text", text: "after" },
      ] },
    } } }], "codex");
    expect(s.messages.map((m: any) => [m.name, m.text, m.images ?? []])).toEqual([
      ["↳ image-server/render", "before", []], ["image", "🖼 图片 ×1", [image]], ["↳ image-server/render", "after", []],
    ]);
  });

  test("旧 payload（纯 text 字符串）仍按 assistant 渲染——历史 journal 兼容", () => {
    const s = project([{ type: "message-completed", body: "老格式文本" }]);
    expect(s.messages[0]).toMatchObject({ role: "assistant", text: "老格式文本" });
  });

  test("toolBrief 摘要字段优先级", () => {
    expect(toolBrief({ command: "ls   -la" })).toBe("ls -la");
    expect(toolBrief({ file_path: "/x" })).toBe("/x");
    expect(toolBrief(null)).toBe("");
  });
});

// 图片可见：tool-result 的 images URL 透传（只放行自家仓路径），无文本纯图也要成行
describe("tool-result 图片投影", () => {
  test("带图结果透传 URL；纯图结果出 name=image 行；非法 URL 被滤", () => {
    const s = project([{ type: "message-completed", body: { role: "tool-result", results: [
      { name: "Bash", content: "done", images: ["/api/agent-image/s1/aaaaaaaaaaaaaaaa.png"] },
      { name: "Read", content: "", images: ["/api/agent-image/s1/bbbbbbbbbbbbbbbb.jpg", "https://evil.example/x.png"] },
      { name: "空的", content: "", images: [] },
    ] } }]);
    expect(s.messages).toHaveLength(2);
    expect(s.messages[0]).toMatchObject({ role: "tool", name: "↳ Bash", images: ["/api/agent-image/s1/aaaaaaaaaaaaaaaa.png"] });
    expect(s.messages[1]).toMatchObject({ role: "tool", name: "image", text: "🖼 图片 ×1", images: ["/api/agent-image/s1/bbbbbbbbbbbbbbbb.jpg"] });
  });
});

// 分类表查不到就静默丢弃，是「有真错误却什么都不显示」的直接成因（2026-08-24：lock_conflict
// 不在表里，用户只看到「失败 1」，而真错误一直躺在 payload blob 里）。
describe("notice 分类不许被吞", () => {
  test("锁冲突透出可操作提示", () => {
    const s = project([{ type: "provider-notice", body: { category: "lock_conflict", tail: "already has an active writer" } }]);
    expect(s.messages).toHaveLength(1);
    expect(s.messages[0].text).toContain("already has an active writer");
    expect(s.messages[0].text).toContain("终端");
    expect(s.messages[0].name).toBe("error");
  });
  test("上一轮遗留的后台任务通知透出到会话里", () => {
    // 后台任务是随上一轮 CLI 一起没的，而 agent 上一轮多半承诺了「跑完自动怎样」——不透出，
    // 用户就会一直等一件永远不会发生的事（2026-08-31 实撞：等「插上线自动装 iOS」）
    const s = project([{ type: "provider-notice", body: { category: "background_task", message: "上一轮的后台任务 bg-1 → stopped：No completion record was found" } }]);
    expect(s.messages).toHaveLength(1);
    expect(s.messages[0].text).toContain("bg-1");
    // 要让人看见，但不是本轮失败：标 warning（黄条，没有「重试」）
    expect(s.messages[0]).toMatchObject({ name: "warning", text: "⚠️ 上一轮的后台任务 bg-1 → stopped：No completion record was found" });
  });
  test("本轮后台任务的状态变化（包括 → failed）是过程，不是失败：name=background、不带 ⚠️，也不顶掉本轮真正的失败原因", () => {
    // 2026-11-06 实撞：agent 后台跑的测试挂了（→ failed），被画成失败红条带「重试」，点了把人的消息原样又发一遍
    const s = project([{ type: "started" }, { type: "provider-notice", body: { category: "background_task", message: "后台任务 ba2fgimuv → failed：Run new PG tests" } }]);
    expect(s.messages).toEqual([expect.objectContaining({ role: "system", name: "background", text: "后台任务 ba2fgimuv → failed：Run new PG tests" })]);
    const done = project([{ type: "started" }, { type: "provider-notice", body: { category: "background_task", message: "后台任务 b1 → completed：ok" } }]);
    expect(done.messages[0]).toMatchObject({ name: "background", text: "后台任务 b1 → completed：ok" });
    const thenDied = project([{ type: "started" }, { type: "message-completed", body: { role: "assistant", text: "在跑" } }, { type: "provider-notice", body: { category: "background_task", message: "后台任务 b1 → failed：x" } }, { type: "failed", reason: "provider_exit", exitCode: 143 }]);
    expect(thenDied.messages.at(-1)).toMatchObject({ name: "error", text: "⚠️ 这一轮中途退出：provider_exit（exit 143）" });
  });
  test("adapter 判的「一直不汇报 / 结束了没汇报」：warning，不是本轮失败", () => {
    for (const message of ["后台任务 30 分钟仍未汇报，已停止", "后台任务已结束，但没有收到汇报"]) {
      const s = project([{ type: "provider-notice", body: { category: "background_task", message } }]);
      expect(s.messages[0]).toMatchObject({ name: "warning", text: `⚠️ ${message}` });
    }
  });
  test("表里没有的分类原样透出，不静默丢弃", () => {
    const s = project([{ type: "provider-notice", body: { category: "brand_new_failure_mode", tail: "провал" } }]);
    expect(s.messages).toHaveLength(1);
    expect(s.messages[0].text).toContain("brand_new_failure_mode");
    expect(s.messages[0].text).toContain("провал");
  });
  test("未知分类且无任何详情才允许沉默（没内容可给用户看）", () => {
    expect(project([{ type: "provider-notice", body: { category: "empty_unknown" } }]).messages).toHaveLength(0);
  });
});

// notice 噪音治理：空详情 api_error 是旧 adapter 误标的 status 帧（历史 journal 里还有），不许渲染
describe("notice 渲染边界", () => {
  test("Codex 重连后拒绝模型，字符串和结构化终态只解释一次，主助手带回可操作的原因", async () => {
    const { reportFromCommand } = await import("../../command-report.ts");
    const message = "The 'example-model' model is not supported when using Codex with a ChatGPT account.";
    for (const reconnect of [false, true]) {
      const s = project([
        { type: "started" },
        ...(reconnect ? [{ type: "provider-notice", body: { category: "api_error", message: "Reconnecting... 3/5" } }] : []),
        { type: "provider-notice", body: { category: "api_error", message } },
        { type: "provider-notice", body: { category: "api_error", error: { message, request: "private-data" } } },
        { type: "failed", reason: "provider_result_error" },
      ], "codex");
      expect(s.messages.filter(m => m.text.includes("不支持"))).toHaveLength(1);
      const result = reportFromCommand("failed", s.messages, "2026-08-20T00:00:00Z", "2026-08-20T00:01:00Z");
      expect(result.outcome).toBe("failed");
      expect(result.report).toContain("当前 ChatGPT 账号不支持所选模型");
      expect(result.report).toContain("切换");
      expect(result.report).not.toMatch(/private-data|object Object|Reconnecting/);
    }
  });
  test("只投影可用的诊断文字，过滤敏感信息，空对象不能盖掉有效原因", () => {
    const s = project([
      { type: "provider-notice", body: { category: "api_error", message: " ", error: {
        message: "请求失败 https://example.org/?key=private-url\nAuthorization: Bearer private-header\napi_key=private-key\nsk-private-secret",
        stack: "private-stack", request: { cookie: "private-cookie" },
      } } },
      { type: "provider-notice", body: { category: "api_error", error: { unknown: "private-field" } } },
      { type: "failed", reason: "provider_result_error" },
    ], "codex");
    expect(s.messages).toHaveLength(1);
    expect(s.messages[0].text).toContain("请求失败");
    expect(s.messages[0].text).not.toMatch(/private|object Object/);
    const opaque = project([
      { type: "provider-notice", body: { category: "api_error", error: { request: "private" } } },
      { type: "failed", reason: "provider_result_error" },
    ], "codex");
    expect(opaque.messages[0].text).toContain("未返回可显示的原因");
    expect(opaque.messages[0].text).not.toMatch(/private|object Object/);
  });
  test("同文警告不能吞掉真正的失败，保留方括号开头的状态", () => {
    const message = "[HTTP 503] upstream unavailable";
    const s = project([
      { type: "provider-notice", body: { category: "provider_warning", message } },
      { type: "provider-notice", body: { category: "api_error", error: { message } } },
      { type: "failed", reason: "provider_result_error" },
    ], "codex");
    expect(s.messages.at(-1)).toMatchObject({ name: "error", text: "⚠️ " + message });
  });
  test("stderr 在正常收尾转为提示时仍保持脱敏", () => {
    for (const tail of ["Authorization: Bearer private-demo", "codex_core::tools::router: rejected: api_key=private-demo"]) {
      const s = project([
        { type: "provider-notice", body: { category: "stderr", tail } },
        { type: "completed" },
      ], "codex");
      expect(s.messages[0].name).toBe("warning");
      expect(s.messages[0].text).not.toContain("private-demo");
    }
  });
  test("空详情 api_error 跳过；带详情的照常透出", () => {
    const s = project([
      { type: "provider-notice", body: { category: "api_error" } },
      { type: "provider-notice", body: { category: "api_error", message: "500 upstream" } },
    ]);
    expect(s.messages).toHaveLength(1);
    expect(s.messages[0].text).toBe("⚠️ 500 upstream");
  });
  test("压缩成功显 ✅ 且不带 error 标记", () => {
    const s = project([{ type: "provider-notice", body: { category: "compact_ok" } }]);
    expect(s.messages[0]).toMatchObject({ role: "system", text: "✅ 上下文已压缩" });
    expect(s.messages[0].name).toBeUndefined();
  });
});

// 一条 failed 的 run 以前在界面上等于什么都没发生：turn 拨回 idle，没有任何消息。
// 用户那条消息（来自 command journal 的投影）孤零零挂着——「上屏了但 AI 没反应」就是这么来的。
describe("失败的 turn 不许在界面上无声无息", () => {
  test("provider_busy 失败留下可见解释", () => {
    const s = project([{ type: "started" }, { type: "failed", reason: "provider_busy" }]);
    expect(s.messages).toHaveLength(1);
    expect(s.messages[0]).toMatchObject({ role: "system", name: "error" });
    expect(s.messages[0].text).toContain("没送到");
    expect(s.turn).toBe("idle");
  });
  test("其它失败原因也照样透出", () => {
    const s = project([{ type: "failed", reason: "provider_exit" }]);
    expect(s.messages[0].text).toContain("provider_exit");
  });
  test("退出码一并透出；已经出过消息的轮次说「中途退出」而不是「没跑起来」", () => {
    expect(project([{ type: "started" }, { type: "failed", reason: "provider_exit", exitCode: 7 }]).messages[0].text).toBe("⚠️ 这一轮没跑起来：provider_exit（exit 7）");
    const midway = project([{ type: "started" }, { type: "message-completed", body: { role: "tool", type: "command_execution", item: { command: "ls", aggregated_output: "a" } } }, { type: "failed", reason: "provider_exit", exitCode: 143 }], "codex");
    expect(midway.messages.at(-1)).toMatchObject({ role: "system", name: "error", text: "⚠️ 这一轮中途退出：provider_exit（exit 143）" });
  });
  // 2026-10-17 实撞：codex 每轮都报一条 config.toml 不认识的键（连报两遍），本轮被外部 SIGTERM 时
  // 这条警告把「这一轮没跑起来」顶掉了——用户只看见它，以为是它把任务弄坏了
  test("provider 非致命警告：不算失败解释、标 warning、同一会话同一条只显示一次", () => {
    const warning = { category: "provider_warning", message: "Codex is ignoring 3 unrecognized configuration settings." };
    const s = project([
      { type: "started" }, { type: "provider-notice", body: warning }, { type: "provider-notice", body: warning },
      { type: "message-completed", body: { role: "tool", type: "command_execution", item: { command: "ls", aggregated_output: "a" } } },
      { type: "failed", reason: "provider_exit", exitCode: 143 },
      { type: "started", commandId: "c2" }, { type: "provider-notice", body: warning, commandId: "c2" }, { type: "completed", commandId: "c2" },
    ], "codex");
    const warnings = s.messages.filter((m: any) => m.name === "warning");
    expect(warnings).toEqual([expect.objectContaining({ role: "system", text: "⚠️ Codex 警告（本轮照常继续）：Codex is ignoring 3 unrecognized configuration settings." })]);
    expect(s.messages.at(-1)).toMatchObject({ role: "system", name: "error", text: "⚠️ 这一轮中途退出：provider_exit（exit 143）" });
    // 不同的警告照常各显示一次
    expect(project([{ type: "provider-notice", body: warning }, { type: "provider-notice", body: { category: "provider_warning", message: "Falling back from WebSockets to HTTPS transport." } }], "codex").messages).toHaveLength(2);
  });
  test("已经有 notice 讲过原因的失败不重复报", () => {
    const s = project([{ type: "provider-notice", body: { category: "rate_limited", message: "429" } }, { type: "failed", reason: "provider_result_error" }]);
    expect(s.messages).toHaveLength(1);
    expect(s.messages[0].text).toContain("限流");
  });
  test("agy pending question 带图被拒：pending_question_text_only 与历史 api_error 均投影为中文提示", () => {
    const expected = "⚠️ 当前有未回答的提问卡，Antigravity 暂不支持带图片回答；请先在上方卡片选择或用纯文字回复，再发送图片";
    const sNew = project([
      { type: "provider-notice", body: { category: "pending_question_text_only", message: "Images can't answer the agent's pending question; reply in text" } },
      { type: "failed", reason: "provider_result_error" },
    ], "agy");
    expect(sNew.messages).toEqual([expect.objectContaining({ role: "system", name: "error", text: expected })]);

    const sLegacy = project([
      { type: "provider-notice", body: { category: "api_error", message: "Images can't answer the agent's pending question; reply in text" } },
      { type: "failed", reason: "provider_result_error" },
    ], "agy");
    expect(sLegacy.messages).toEqual([expect.objectContaining({ role: "system", name: "error", text: expected })]);
  });
  test("completed 与用户自己按的 interrupted 不加噪音", () => {
    expect(project([{ type: "completed" }]).messages).toHaveLength(0);
    expect(project([{ type: "interrupted", reason: "user_interrupt" }]).messages).toHaveLength(0);
    expect(project([{ type: "interrupted", reason: "user_interrupt" }]).turnEnds.map((e: any) => e.type)).toEqual(["interrupted"]);   // 没有消息，但这一轮怎么结束的要留下
  });

  test("agy ask_question：保留前文方案、生成结构化 askUser、抑制 - [1] 兜底重复列表与跨轮次重复 tool_call_update", () => {
    const askInput = {
      questions: [
        {
          question: "第 1 步对未安装的 CLI 工具，支持到哪一层？",
          options: [
            "(Recommended) 自动探测 + 一键设主力",
            "仅做自动探测 + 复制官方命令",
          ],
        },
        {
          question: "需要导入哪些数据源？",
          is_multi_select: true,
          options: [
            "(Recommended) Claude 历史",
            "(Recommended) AGY 历史",
            "Codex 历史",
          ],
        },
      ],
    };
    const agyEcho = [
      "",
      "第 1 步对未安装的 CLI 工具，支持到哪一层？",
      "- [1] (Recommended) 自动探测 + 一键设主力",
      "- [2] 仅做自动探测 + 复制官方命令",
      "",
      "需要导入哪些数据源？",
      "- [1] (Recommended) Claude 历史",
      "- [2] (Recommended) AGY 历史",
      "- [3] Codex 历史",
      "",
    ].join("\n");

    const s = project([
      { type: "started", commandId: "c1" },
      {
        type: "message-completed", commandId: "c1",
        body: {
          role: "assistant",
          text: "## 完整 Onboarding 方案\n\n这里是 60 行正式方案正文。\n\n拍板下面 2 个边界即可开干：",
          thinking: ["先梳理 CLI 探测与历史导入链路"],
          tools: [
            { id: "call_steps_1", name: "TodoWrite", input: { steps: [{ title: "调研", status: "done" }] } },
            { id: "call_ask_1", name: "AskUserQuestion", input: askInput },
          ],
        },
      },
      { type: "delta", commandId: "c1", body: { role: "assistant", text: agyEcho } },
      { type: "message-completed", commandId: "c1", body: { role: "assistant", text: agyEcho, thinking: [], tools: [] } },
      { type: "completed", commandId: "c1" },
      // 下一轮用户作答时 agy acp 补发上一轮 call_ask_1 的 completed 更新，必须按 id 去重
      { type: "started", commandId: "c2" },
      {
        type: "message-completed", commandId: "c2",
        body: { role: "assistant", text: "", thinking: [], tools: [{ id: "call_ask_1", name: "AskUserQuestion", input: askInput }] },
      },
      { type: "message-completed", commandId: "c2", body: { role: "assistant", text: "收到选择，开始实现。", thinking: [], tools: [] } },
      { type: "completed", commandId: "c2" },
    ], "agy");

    expect(s.messages.map((m: any) => [m.role, m.name ?? ""])).toEqual([
      ["thinking", ""],
      ["tool", "TodoWrite"],
      ["assistant", ""],
      ["tool", "AskUserQuestion"],
      ["assistant", ""],
    ]);
    expect(s.messages[2].text).toContain("这里是 60 行正式方案正文");
    expect(s.messages[3].askUser).toEqual({
      id: "call_ask_1",
      questions: [
        {
          id: "q1",
          question: "第 1 步对未安装的 CLI 工具，支持到哪一层？",
          options: [
            { label: "自动探测 + 一键设主力", description: "", recommended: true },
            { label: "仅做自动探测 + 复制官方命令", description: "" },
          ],
        },
        {
          id: "q2",
          question: "需要导入哪些数据源？",
          multiSelect: true,
          options: [
            { label: "Claude 历史", description: "", recommended: true },
            { label: "AGY 历史", description: "", recommended: true },
            { label: "Codex 历史", description: "" },
          ],
        },
      ],
    });
    expect(s.messages.some((m: any) => m.text.includes("- [1]"))).toBe(false);
    expect(s.messages[4].text).toBe("收到选择，开始实现。");
  });

  test("超过 6000 字的长篇核查报告在会话投影中完整保留尾部（不再静默截断在 6000 字）", () => {
    const longReport = `${"核查结论段落。".repeat(900)}\n\n### 覆盖限制与执行边界\n- 执行边界：严格只读，未修改原飞书日报。`;
    expect(longReport.length).toBeGreaterThan(6000);
    const s = project([{ type: "message-completed", body: { role: "assistant", text: longReport, thinking: [], tools: [] } }], "agy");
    expect(s.messages).toHaveLength(1);
    expect(s.messages[0].text).toBe(longReport);
    expect(s.messages[0].text.endsWith("严格只读，未修改原飞书日报。")).toBe(true);
  });

  test("turnStartedAt 按当前活跃轮次 started 事件投影，终态清空，续跑新轮次刷新为新启动时间", () => {
    const t0 = Date.parse("2026-08-20T00:00:00.000Z");
    const running1 = project([
      { type: "started", commandId: "c1" },
      { type: "delta", commandId: "c1", body: "hi" },
      { type: "message-completed", commandId: "c1", body: { role: "assistant", text: "hi" } },
    ]);
    expect(running1.turn).toBe("running");
    expect(running1.turnStartedAt).toBe(t0);

    const idle1 = project([
      { type: "started", commandId: "c1" },
      { type: "completed", commandId: "c1" },
    ]);
    expect(idle1.turn).toBe("idle");
    expect(idle1.turnStartedAt).toBeUndefined();

    const running2 = project([
      { type: "started", commandId: "c1" },
      { type: "completed", commandId: "c1" },
      { type: "started", commandId: "c2" },
      { type: "delta", commandId: "c2", body: "next" },
    ]);
    expect(running2.turn).toBe("running");
    expect(running2.turnStartedAt).toBe(t0 + 2_000);
  });

  test.each([
    ["COMPLETED", "completed", "done", "调研已完成"],
    ["LIMIT", "completed", "failed", "没办成：⚠️ 撞到限流：HTTP 429 Too Many Requests"],
    ["FAILED", "failed", "failed", "没办成：⚠️ boom"],
  ] as const)("Codex 拒单后输出答复，再处理 stderr 和终态，验证最终汇报 %s", async (scenario, terminal, outcome, report) => {
    const { CodexRunnerProvider } = await import("../../providers/codex/adapter.ts");
    const { reportFromCommand } = await import("../../command-report.ts");
    const fake = join(import.meta.dir, "../../providers/codex/testing/fake-codex.ts");
    const provider = new CodexRunnerProvider([process.execPath, fake], { ...process.env, NODE_ENV: "test", OWNWARD_CODEX_FAKE: "1" });
    const input = JSON.stringify({ text: "TOOL_REJECTED_STDERR_" + scenario, cwd: tmpdir(), images: [],
      options: { access: "workspace-write", extraDirs: [], home: { kind: "default" } } });
    const events = [];
    try {
      for await (const e of provider.execute({
        schemaVersion: 1, commandId: "c1", runId: "r1", sessionId: "s1", providerId: "codex",
        kind: "start-run", acceptedAt: new Date().toISOString(),
      }, input)) events.push({ type: e.type, reason: e.reason, body: e.payload && JSON.parse(e.payload) });
    } finally { await provider.close(); }
    expect(events.at(-1)?.type).toBe(terminal);
    const state = project(events, "codex");
    expect(reportFromCommand(terminal, state.messages, "2026-08-20T00:00:00Z", "2026-08-20T00:01:00Z")).toEqual({ outcome, report });
  });

  test("旧 Runner 在答复后补发的误标限流工具日志既不能翻盘成功，也不能冒充退出原因", async () => {
    const { reportFromCommand } = await import("../../command-report.ts");
    const tail = '2026-12-29T16:07:10.429671Z ERROR codex_core::tools::router: error=exec_command failed: CreateProcess { message: "Rejected(\\\"<command>\\\")" }\n';
    const events = [
      { type: "message-completed", body: { role: "assistant", text: "报告已完成" } },
      { type: "usage", body: {} },
      { type: "provider-notice", body: { category: "rate_limited", source: "stderr", tail } },
    ];
    for (const type of ["completed", "failed"] as const) {
      const terminal = type === "completed" ? { type } : { type, reason: "provider_exit", exitCode: 7 };
      const { messages } = project([...events, terminal], "codex");
      const out = reportFromCommand(type, messages, "2026-08-20T00:00:00Z", "2026-08-20T00:01:00Z");
      expect(JSON.stringify(messages)).not.toMatch(/撞到限流|<command>/);
      if (type === "completed") expect(out).toEqual({ outcome: "done", report: "报告已完成" });
      else expect(out).toMatchObject({ outcome: "failed", report: expect.stringContaining("exit 7") });
    }
  });

  // 2026-12-06 20261206-ijqt 实撞：历史 journal 中 turn.completed 前落盘的 Codex tools::router stderr 降级为 warning，
  // 既不画红框/重试，也不让 reportFromCommand 把已完成的调研翻盘成「没办成」
  test("已 completed 轮次的普通 stderr 降级为 warning 且不翻盘主助手汇报；failed 轮次仍保留为 error", async () => {
    const { reportFromCommand } = await import("../../command-report.ts");
    const longCmd = "echo " + "x".repeat(600);
    const routerTail = `2026-12-06T15:35:32.327447Z ERROR codex_core::tools::router: error=exec_command failed: CreateProcess { message: "Rejected(\\"\`/bin/zsh -lc '${longCmd}; rm -f a'\` rejected: rm -f style commands are not permitted. Use a safer approach\\")" }`;
    const okState = project([
      { type: "started", commandId: "c-ijqt" },
      { type: "message-completed", commandId: "c-ijqt", body: { role: "assistant", text: "Android 和 iOS 都未接入远程推送，报告已提交。" } },
      { type: "provider-notice", commandId: "c-ijqt", body: { category: "stderr", source: "stderr", tail: routerTail } },
      { type: "completed", commandId: "c-ijqt" },
    ], "codex");
    const last = okState.messages.at(-1);
    expect(last).toMatchObject({ role: "system", name: "warning" });
    expect(last?.text).toContain("部分命令被安全策略拒绝（rm -f style commands are not permitted. Use a safer approach）");

    const rep = reportFromCommand("completed", okState.messages, "2026-08-20T00:00:00.000Z", "2026-08-20T00:01:00.000Z");
    expect(rep.outcome).toBe("done");
    expect(rep.report).toContain("Android 和 iOS 都未接入远程推送");

    const failedState = project([
      { type: "started", commandId: "c-fail" },
      { type: "provider-notice", commandId: "c-fail", body: { category: "stderr", source: "stderr", tail: "fatal crash in codex" } },
      { type: "failed", commandId: "c-fail", reason: "provider_exit", exitCode: 1 },
    ], "codex");
    expect(failedState.messages.at(-1)).toMatchObject({ role: "system", name: "error", text: "⚠️ stderr: fatal crash in codex" });
  });

  test("后台自动 /compact 维护轮（autoCompact=true）：不推进 lastActivityAt、不闪烁 running、不写伪消息/报错，但照常清零 ctxTokens 并记录压缩结局", () => {
    const payloads = new Map<string, unknown>();
    const p = new RunnerAgentStateProjector(
      { ...session, providerId: "agy" } as any,
      (e: any) => payloads.get(e.eventId),
      (id) => (id === "c-compact" || id === "c-compact-fail" ? { kind: "resume-run", autoCompact: true } : { kind: "start-run" }) as any,
    );
    const apply = (i: number, type: string, commandId: string, at: string, body?: unknown) => {
      const eventId = `ac-${i}`;
      if (body !== undefined) payloads.set(eventId, body);
      p.apply({
        eventId, sequence: i + 1, type, at, commandId, runId: `r-${commandId}`, sessionId: "s1", providerId: "agy",
        ...(body !== undefined ? { payloadRef: `payloads/${"0".repeat(64)}.blob` } : {}),
      } as any);
    };
    const bizEnd = "2026-12-08T03:00:27.607Z";
    apply(0, "started", "c-biz", "2026-12-08T02:52:44.000Z");
    apply(1, "usage", "c-biz", "2026-12-08T03:00:20.000Z", { scope: "request", contextTokens: 361_514 });
    apply(2, "message-completed", "c-biz", "2026-12-08T03:00:27.000Z", { role: "assistant", text: "方案已给出" });
    apply(3, "completed", "c-biz", bizEnd);
    const before = p.state();
    expect(before.lastActivityAt).toBe(Date.parse(bizEnd));
    expect(before.ctxTokens).toBe(361_514);
    expect(before.turn).toBe("idle");

    // 后台自动 /compact 开始与进行中：不闪 running、不推进 lastActivityAt、不污染 partial / messages
    apply(4, "dispatching", "c-compact", "2026-12-08T03:01:06.374Z");
    apply(5, "started", "c-compact", "2026-12-08T03:01:06.388Z");
    apply(6, "delta", "c-compact", "2026-12-08T03:01:10.000Z", "compacting...");
    apply(7, "message-completed", "c-compact", "2026-12-08T03:01:20.000Z", { role: "assistant", text: "Compacted." });
    expect(p.compactOutcome("c-compact")).toBe("running");
    const mid = p.state();
    expect(mid.turn).toBe("idle");
    expect(mid.alive).toBe(false);
    expect(mid.partial).toBe("");
    expect(mid.lastActivityAt).toBe(Date.parse(bizEnd));
    expect(mid.messages).toHaveLength(1);

    // 自动 /compact 完成：同步 commands / turn 用量并清零 ctxTokens，但 lastActivityAt / turnEnds 仍锁定在业务轮
    apply(8, "session-updated", "c-compact", "2026-12-08T03:02:00.000Z", { commands: ["compact", "clear"] });
    apply(9, "usage", "c-compact", "2026-12-08T03:02:06.471Z", { scope: "turn", inputTokens: 100, outputTokens: 20, contextWindow: 1_000_000 });
    apply(10, "provider-notice", "c-compact", "2026-12-08T03:02:06.471Z", { category: "compact_ok" });
    apply(11, "completed", "c-compact", "2026-12-08T03:02:06.471Z");
    expect(p.compactOutcome("c-compact")).toBe("ok");
    const after = p.state();
    expect(after.lastActivityAt).toBe(Date.parse(bizEnd));
    expect(after.turn).toBe("idle");
    expect(after.ctxTokens).toBeUndefined();
    expect(after.ctxWindow).toBe(1_000_000);
    expect(after.commands).toEqual(["compact", "clear"]);
    expect(after.turnEnds).toHaveLength(1);
    expect(after.messages).toHaveLength(1);

    // 自动 /compact 失败：不向主对话写入红条 error，仅记录失败状态
    apply(12, "started", "c-compact-fail", "2026-12-08T03:20:00.000Z");
    apply(13, "provider-notice", "c-compact-fail", "2026-12-08T03:20:05.000Z", { category: "compact_failed", error: "timeout" });
    apply(14, "failed", "c-compact-fail", "2026-12-08T03:20:05.000Z", undefined);
    expect(p.compactOutcome("c-compact-fail")).toBe("failed");
    expect(p.state().messages).toHaveLength(1);
    expect(p.state().lastActivityAt).toBe(Date.parse(bizEnd));
  });

  test("结构化工具身份/终态投影：保留 callId、toolName、outcome、exitCode、editedPaths 与空报错兜底，turnEnds 带 commandId", () => {
    const s = project([
      { type: "message-completed", body: { role: "assistant", text: "", thinking: [], tools: [{ id: "tc-1", name: "Bash", input: { command: "false" } }] } },
      { type: "message-completed", body: { role: "tool", error: true, callId: "tc-1", toolName: "Bash", outcome: "error", exitCode: 1, content: [""] } },
      { type: "message-completed", body: { role: "tool", error: true, callId: "tc-2", toolName: "mcp_agy-fast_fast_apply_edits", outcome: "partial", editedPaths: ["src/a.ts", "src/b.ts"], content: ["Partial edit applied"] } },
      { type: "message-completed", body: { role: "tool", error: true, callId: "tc-3", toolName: "Write", outcome: "denied", content: ["Blocked by approval policy"] } },
      { type: "message-completed", body: { role: "tool-result", results: [{ callId: "tc-4", name: "Edit", outcome: "ok", editedPaths: ["src/c.ts"], content: "ok" }] } },
      { type: "completed" },
    ], "agy");
    expect(s.messages[0]).toMatchObject({ role: "tool", name: "Bash", toolName: "Bash", callId: "tc-1" });
    expect(s.messages[0].outcome).toBeUndefined();
    expect(s.messages[1]).toMatchObject({ role: "tool", name: "⚠️ Bash", toolName: "Bash", callId: "tc-1", outcome: "error", exitCode: 1, text: "工具失败，未返回详情" });
    expect(s.messages[2]).toMatchObject({ role: "tool", name: "⚠️ mcp_agy-fast_fast_apply_edits", toolName: "mcp_agy-fast_fast_apply_edits", callId: "tc-2", outcome: "partial", editedPaths: ["src/a.ts", "src/b.ts"] });
    expect(s.messages[3]).toMatchObject({ role: "tool", name: "⛔ Write", toolName: "Write", callId: "tc-3", outcome: "denied" });
    expect(s.messages[4]).toMatchObject({ role: "tool", name: "↳ Edit", toolName: "Edit", callId: "tc-4", outcome: "ok", editedPaths: ["src/c.ts"] });
    expect(s.turnEnds[0]).toMatchObject({ type: "completed", commandId: "c1" });

    // Codex 非零退出与 MCP 错误投影保留 callId、outcome 与原始退出码；成功 file_change 带 editedPaths
    const cx = project([
      { type: "message-completed", body: { role: "tool", type: "command_execution", item: { id: "cx-1", command: "false", aggregated_output: "", exit_code: 1 } } },
      { type: "message-completed", body: { role: "tool", type: "command_execution", item: { id: "cx-2", command: "echo hi", aggregated_output: "hi", exit_code: 0 } } },
      { type: "message-completed", body: { role: "tool", type: "file_change", item: { id: "cx-3", changes: [{ kind: "update", path: "src/x.ts" }] } } },
      { type: "message-completed", body: { role: "tool", type: "mcp_tool_call", item: { id: "cx-4", server: "ownward", tool: "list_roles", status: "failed", error: { message: "boom" } } } },
    ], "codex");
    expect(cx.messages[0]).toMatchObject({ name: "⚠️ $", toolName: "$", callId: "cx-1", outcome: "error", exitCode: 1, text: "false\n(exit 1)" });
    expect(cx.messages[1]).toMatchObject({ name: "$", toolName: "$", callId: "cx-2", outcome: "ok", exitCode: 0 });
    expect(cx.messages[2]).toMatchObject({ name: "✎ 文件", callId: "cx-3", outcome: "ok", editedPaths: ["src/x.ts"] });
    expect(cx.messages[3]).toMatchObject({ name: "⚠️ ownward/list_roles", toolName: "ownward/list_roles", callId: "cx-4", outcome: "error", text: "boom" });
  });

  test("turn 命令进入 dispatching 即投影为 running（覆盖 AGY 冷启动 initialize 握手窗口），控制命令与自动 /compact 不受影响", () => {
    const t0 = Date.parse("2026-12-11T07:16:29.000Z");
    const s1 = project([{ type: "dispatching", commandId: "c1" }], "agy");
    expect(s1.turn).toBe("running");
    expect(s1.alive).toBe(true);
    expect(s1.turnStartedAt).toBe(Date.parse("2026-08-20T00:00:00.000Z"));

    // started 到达后保持 running 并以 started 时刻校准 turnStartedAt
    const s2 = project([{ type: "dispatching", commandId: "c1" }, { type: "started", commandId: "c1" }], "agy");
    expect(s2.turn).toBe("running");
    expect(s2.alive).toBe(true);
    expect(s2.turnStartedAt).toBe(Date.parse("2026-08-20T00:00:01.000Z"));

    // started 前直接 failed（如 CLI 无法启动）：回落 idle 且留下报错
    const s3 = project([{ type: "dispatching", commandId: "c1" }, { type: "failed", commandId: "c1", reason: "provider_unavailable" }], "agy");
    expect(s3.turn).toBe("idle");
    expect(s3.alive).toBe(false);
    expect(s3.turnStartedAt).toBeUndefined();
    expect(s3.messages.at(-1)).toMatchObject({ role: "system", name: "error" });

    // 控制命令（set-options）的 dispatching 不应把会话闪成 running
    const p = new RunnerAgentStateProjector(
      { id: "s1", providerId: "agy", nativeRef: null, cwd: "/tmp", control: "ownward", recoverable: true, taskIds: ["t1"], source: "native", createdAt: new Date(t0).toISOString(), updatedAt: new Date(t0).toISOString() },
      () => null,
      () => ({ kind: "set-options" }),
    );
    p.apply({ schemaVersion: 1, eventId: "ctrl-d", sequence: 1, type: "dispatching", at: new Date(t0).toISOString(), commandId: "c-ctrl", runId: "r-ctrl", sessionId: "s1", providerId: "agy" });
    expect(p.state().turn).toBe("idle");
    expect(p.state().alive).toBe(false);
  });
});

// 主助手的两块纯逻辑：模型决定 → 可执行计划（白名单校验 + 降级），对话记录 → 前端状态（在途 / 没下文的 orphan）。
// 真正派任务、调模型的那半走集成路径（dispatchTask / llmJson），这里只盯「模型编出来的 id 不许落成真实动作」
// 和「每句话都要有下文」两条规则。
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { appendLedger } from "./agent-mcp.ts";
import { NO_CONCLUSION } from "./command-report.ts";
import { appendAssistantNotice, assistantEngine, assistantState, filterRoutineShiftNotices, isRoutineShiftNotice, orgTurnReplies, readArchivedThreads, readThread, recoverOrgPending, setThreadArchived, sweepOrgMainTurns, threadInheritedEngine } from "./assistant.ts";
import { assistantRecoverOrphans, clipPayload, isModelWritten, LONG_TEXT, MAX_TEXT, parseThread, PAYLOAD_TEXT, planFromDecision, plannerView, verbatimForLong, sweepAssistantReports, textForSend, threadState, useAssistantOutboundForTest, type AssistantMsg, type AssistantOrigin, type RoleBrief, type TaskBrief } from "./assistant.ts";
import type { CommandDeps } from "./command-report.ts";

const roles: RoleBrief[] = [
  { id: "owner-internal", name: "ownward Owner", type: "project", primaryProject: "internal", dir: "/w/internal" },
  { id: "owner-voice-bot", name: "voice-bot Owner", type: "project", primaryProject: "voice-bot", dir: "/w/voice-bot" },
  { id: "domain-toolchain", name: "本机与工具链", type: "project", origin: "domain" },
];
const tasks: TaskBrief[] = [{ id: "20261029-f3k2", title: "派发弹窗最近目录排序", roleId: "owner-internal", roleName: "ownward Owner", project: "internal", status: "running" }];
const ctx = (userText = "修一下排序") => ({ roles, tasks, userText });

test("共享降级不接管刚派出、尚未写回派发卡的独立任务", async () => {
  const { simpleTaskFilter, sharedConversationMessages } = await import("./assistant.ts");
  const legacy: AssistantMsg = { role: "user", id: "old", text: "旧话题", ts: "1" };
  const fresh: AssistantMsg = { ...legacy, id: "new", isolated: true };
  const receipt: AssistantMsg = { role: "assistant", id: "dispatch", replyTo: fresh.id, ts: "2", text: "已派出", dispatch: { taskId: "new-task", mode: "new" } };
  const all = [legacy, fresh, receipt];
  const shared = simpleTaskFilter(legacy, all, sharedConversationMessages(all));
  expect(shared({ id: "unclaimed", mainRequestId: "dispatching" })).toBe(false);
  expect(shared({ id: "new-task" })).toBe(false);
  expect(shared({ id: "direct" })).toBe(true);
  const local = simpleTaskFilter(fresh, all, [fresh, receipt]);
  expect(local({ id: "new-task", mainRequestId: "owned" })).toBe(true);
  expect(local({ id: "direct" })).toBe(false);
});

test("局部引擎只接受允许的 provider、model 与 effort", () => {
  expect(assistantEngine(undefined)).toBeUndefined();
  expect(assistantEngine({ provider: "claude", model: "", effort: "", access: "full-access" })).toEqual({ provider: "claude" });
  expect(assistantEngine({ provider: "claude", model: "sonnet", effort: "low" })).toEqual({ provider: "claude", model: "sonnet", effort: "low" });
  for (const invalid of [null, {}, { provider: 1 }, { provider: "unknown" }, { provider: "claude", effort: 1 }, { provider: "claude", effort: "ultra" }]) {
    expect(() => assistantEngine(invalid)).toThrow();
  }
});

test("/api/assistant/dispatch-role 校验并透传 engine 三元组，非法引擎返回 400", async () => {
  const root = mkdtempSync(join(tmpdir(), "ownward-dispatch-role-engine-"));
  const cfgRoot = mkdtempSync(join(tmpdir(), "ownward-dispatch-role-cfg-"));
  try {
    const wb = JSON.stringify(join(import.meta.dir, "workbench.ts"));
    const script = `const{handleWorkbench}=await import(${wb});` +
      `const call=async(body)=>{const u=new URL("http://localhost/api/assistant/dispatch-role");` +
      `const r=await handleWorkbench(new Request(u,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body)}),u);` +
      `return{status:r.status,body:await r.json()}};` +
      `const badProv=await call({roleId:"owner-x",text:"跑一版",engine:{provider:"bogus",model:"m",effort:"low"}});` +
      `const badEff=await call({roleId:"owner-x",text:"跑一版",engine:{provider:"claude",model:"sonnet",effort:"ultra"}});` +
      `const validEngine=await call({roleId:"owner-x",text:"跑一版",engine:{provider:"claude",model:"sonnet",effort:"low"}});` +
      `const noEngine=await call({roleId:"owner-x",text:"跑一版"});` +
      `console.log(JSON.stringify({badProv,badEff,validEngine,noEngine}));`;
    const proc = Bun.spawn([process.execPath, "--eval", script], {
      cwd: import.meta.dir,
      env: { ...process.env, OWNWARD_DATA_ROOT: root, OWNWARD_CONFIG_ROOT: cfgRoot },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    expect(code, err).toBe(0);
    const res = JSON.parse(out.trim().split("\n").at(-1)!);
    expect(res.badProv.status).toBe(400);
    expect(res.badEff.status).toBe(400);
    // 合法 engine 经过 assistantEngine 校验放行到 dispatchToRole（隔离数据下无此角色返回 409「这个角色现在不可用」）
    expect(res.validEngine.status).toBe(409);
    expect(res.validEngine.body.msg).toContain("不可用");
    expect(res.noEngine.status).toBe(409);
    expect(res.noEngine.body.msg).toContain("不可用");
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(cfgRoot, { recursive: true, force: true });
  }
});

describe("planFromDecision", () => {
  test("dispatch：角色在白名单里就派；instruction 为空用原话，宁可原样转交也不派空任务", () => {
    expect(planFromDecision({ action: "dispatch", roleId: "owner-voice-bot", instruction: "盯一下发布", reply: "交给 voice-bot Owner 了" }, ctx()))
      .toEqual({ kind: "dispatch", role: roles[1], instruction: "盯一下发布", reply: "交给 voice-bot Owner 了" });
    const p = planFromDecision({ action: "dispatch", roleId: "owner-internal", instruction: "  " }, ctx("修一下排序"));
    expect(p).toMatchObject({ kind: "dispatch", instruction: "修一下排序" });
  });

  test("模型编出来的角色 id 不派，降级成问人（候选来自真实角色）", () => {
    const p = planFromDecision({ action: "dispatch", roleId: "owner-made-up", instruction: "x" }, ctx());
    expect(p.kind).toBe("ask");
    if (p.kind === "ask") expect(p.options.map((o) => o.roleId)).toEqual(["owner-internal", "owner-voice-bot", "domain-toolchain"]);
  });

  test("follow_up：任务在最近列表里才追加；对不上就当新任务派给它选的角色，再对不上就问", () => {
    expect(planFromDecision({ action: "follow_up", taskId: "20261029-f3k2", instruction: "再加个测试" }, ctx()))
      .toMatchObject({ kind: "follow", task: tasks[0], instruction: "再加个测试" });
    expect(planFromDecision({ action: "follow_up", taskId: "nope", roleId: "owner-internal", instruction: "再加个测试" }, ctx()))
      .toMatchObject({ kind: "dispatch", role: roles[0] });
    expect(planFromDecision({ action: "follow_up", taskId: "nope", roleId: "nope" }, ctx()).kind).toBe("ask");
  });

  test("ask：候选只留真实角色、去重、最多 4 个；一个都不剩就拿全部角色兜底", () => {
    const p = planFromDecision({ action: "ask", options: [{ roleId: "owner-internal", why: "界面" }, { roleId: "fake" }, { roleId: "owner-internal" }, { roleId: "domain-toolchain" }] }, ctx());
    expect(p).toMatchObject({ kind: "ask", options: [{ roleId: "owner-internal", name: "ownward Owner", why: "界面" }, { roleId: "domain-toolchain", name: "本机与工具链" }] });
    expect(planFromDecision({ action: "ask", options: [{ roleId: "fake" }] }, ctx())).toMatchObject({ kind: "ask", options: [{ roleId: "owner-internal" }, { roleId: "owner-voice-bot" }, { roleId: "domain-toolchain" }] });
  });

  test("reply 原样回；引擎没给结果（null / 认不出的动作）就问人，不装作派出去了", () => {
    expect(planFromDecision({ action: "reply", reply: "我负责把活派给角色。" }, ctx())).toEqual({ kind: "reply", reply: "我负责把活派给角色。" });
    const p = planFromDecision(null, ctx());
    expect(p.kind).toBe("ask");
    if (p.kind === "ask") expect(p.reply).toContain("没给出结果");
    expect(planFromDecision({ action: "launch-missiles", roleId: "fake" } as any, ctx()).kind).toBe("ask");
  });
});

describe("threadState", () => {
  const m = (id: string, role: "user" | "assistant", extra: Partial<AssistantMsg> = {}): AssistantMsg => ({ id, role, text: id, ts: "2026-10-29T00:00:00Z", ...extra });
  test("有下文的不算 orphan；在途的算 busy；没下文也不在途的是 orphan（daemon 重启丢了，要让人重发）", () => {
    const msgs = [m("u1", "user"), m("a1", "assistant", { replyTo: "u1" }), m("u2", "user"), m("u3", "user")];
    const s = threadState(msgs, new Set(["u3"]));
    expect(s.busy).toEqual(["u3"]);
    expect(s.orphans).toEqual(["u2"]);
  });
  test("选角色卡被回应过就记成 resolved", () => {
    const msgs = [m("u1", "user"), m("ask1", "assistant", { replyTo: "u1", ask: { options: [], instruction: "x" } }), m("a2", "assistant", { replyTo: "u1", resolves: "ask1" })];
    expect(threadState(msgs, new Set()).resolvedAsks).toEqual(["ask1"]);
  });
  test("坏行跳过，不让整段对话读不出来", () => {
    const raw = `${JSON.stringify(m("u1", "user"))}\n{oops\n\n${JSON.stringify({ id: "x", role: "system", text: "?" })}\n${JSON.stringify(m("a1", "assistant", { replyTo: "u1" }))}\n`;
    expect(parseThread(raw).map((x) => x.id)).toEqual(["u1", "a1"]);
  });
});

describe("isModelWritten：模型改写过的指令不算人的原话（红线 4）", () => {
  test("补成具体名字、加了要求都算改写；原样转交和只差首尾空白不算", () => {
    expect(isModelWritten("给 voice-bot 的巡检加一个测试", "刚才那个加个测试")).toBe(true);
    expect(isModelWritten("修一下排序", "修一下排序")).toBe(false);
    expect(isModelWritten("修一下排序", "  修一下排序\n")).toBe(false);
    expect(isModelWritten("修一下排序", undefined)).toBe(true);   // 找不到原话：宁可当成改写
  });
});

describe("sweepAssistantReports", () => {
  const roots: string[] = [];
  afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
  const NOW = Date.UTC(2026, 10, 2, 1, 10), at = (min: number) => new Date(NOW - min * 60_000).toISOString();
  function thread(...msgs: AssistantMsg[]) {
    const root = mkdtempSync(join(tmpdir(), "ownward-assistant-")); roots.push(root);
    mkdirSync(join(root, "assistant"));
    writeFileSync(join(root, "assistant", "thread.jsonl"), msgs.map((m) => JSON.stringify(m)).join("\n") + "\n");
    return { root, read: () => parseThread(readFileSync(join(root, "assistant", "thread.jsonl"), "utf8")), reports: () => parseThread(readFileSync(join(root, "assistant", "thread.jsonl"), "utf8")).filter((m) => m.report) };
  }
  const user: AssistantMsg = { id: "u1", role: "user", text: "看下上线了吗", ts: at(5) };
  const disp = (id: string, taskId: string, extra: Partial<NonNullable<AssistantMsg["dispatch"]>> = {}, ts = at(5)): AssistantMsg => ({ id, role: "assistant", text: "交给它了", ts, replyTo: "u1", dispatch: { taskId, roleName: "voice-bot Owner", project: "voice-bot", mode: "new", ...extra } });
  const task = (id: string) => ({ id, task: "x", title: "标题", cwd: "/w", mode: "claude-bg", status: "running", project: "p", projectDir: "/w", startedAt: at(5) }) as any;
  const deps = (over: Partial<CommandDeps> = {}): CommandDeps => ({
    tasks: () => [task("t1")], session: (t) => ({ id: `s-${t.id}` }), command: (_s, m) => ({ commandId: `c-${m}`, createdAt: at(4) }),
    terminal: () => ({ type: "completed", at: at(1) }), queued: () => false,
    state: async () => ({ messages: [{ role: "user", text: "x", ts: at(3) }, { role: "assistant", text: "结论", ts: at(2) }] }), ...over,
  });

  test("命令到终态带回一条，再扫不重复；对话状态不受影响", async () => {
    const t = thread(user, disp("d1", "t1"));
    expect(await sweepAssistantReports(deps(), t.root, NOW)).toBe(1);
    expect(await sweepAssistantReports(deps(), t.root, NOW)).toBe(0);
    const msgs = t.read(), r = msgs[msgs.length - 1];
    expect(msgs).toHaveLength(3);
    expect(r).toMatchObject({ role: "assistant", text: "结论", replyTo: "u1", reportFor: "d1", report: { taskId: "t1", roleName: "voice-bot Owner", outcome: "done" } });
    expect(threadState(msgs, new Set()).orphans).toEqual([]);
  });
  test("新任务按 dispatch:<任务 id> 找命令，追加按记下的身份找：同一任务两件事不串", async () => {
    const seen: string[] = [];
    const t = thread(user, disp("d1", "t1"), disp("d2", "t1", { mode: "follow", mutationId: "assistant:u2" }));
    await sweepAssistantReports(deps({
      command: (_s, m) => { seen.push(m); return { commandId: m, createdAt: at(4) }; },
      terminal: (c) => c === "dispatch:t1" ? { type: "completed", at: at(3.5) } : { type: "interrupted", at: at(1) },
      state: async () => ({ messages: [{ role: "assistant", text: "第一轮结论", ts: at(3.8) }, { role: "assistant", text: "第二轮旁白", ts: at(2) }] }),
    }), t.root, NOW);
    expect(seen).toEqual(["dispatch:t1", "assistant:u2"]);
    const rs = t.reports();
    expect(rs.find((m) => m.reportFor === "d1")).toMatchObject({ text: "第一轮结论", report: { outcome: "done" } });
    expect(rs.find((m) => m.reportFor === "d2")).toMatchObject({ report: { outcome: "interrupted" } });
  });
  test("人接着聊时，第一轮的结论不被后面的话顶替", async () => {
    const t = thread(user, disp("d1", "t1"));
    await sweepAssistantReports(deps({
      terminal: () => ({ type: "completed", at: at(3) }),
      state: async () => ({ messages: [{ role: "assistant", text: "第一轮结论", ts: at(3.5) }, { role: "user", text: "再聊别的", ts: at(2.5) }, { role: "assistant", text: "别的结论", ts: at(2) }] }),
    }), t.root, NOW);
    expect(t.reports()[0].text).toBe("第一轮结论");
  });
  test("还没到终态不带（在跑、等审批都这样）；排队的不算丢", async () => {
    const t = thread(user, disp("d1", "t1"), disp("d2", "t1", { mode: "follow", mutationId: "assistant:q" }, at(60)));
    expect(await sweepAssistantReports(deps({ terminal: () => null, queued: (_s, m) => m === "assistant:q" }), t.root, NOW)).toBe(0);
    expect(t.reports()).toHaveLength(0);
  });
  test("被停掉、结果未知、没下发都如实带回；读不出状态下一轮再试；太老的不补", async () => {
    const t = thread(user, disp("stop", "t-stop"), disp("unk", "t-unk"), disp("err", "t-err"), disp("gone", "t-gone"), disp("lost", "t-lost", { mode: "follow", mutationId: "assistant:x" }, at(30)), disp("old", "t1", {}, "2026-01-01T00:00:00.000Z"));
    const added = await sweepAssistantReports(deps({
      tasks: () => ["t-stop", "t-unk", "t-err", "t-lost"].map(task),
      command: (s) => s === "s-t-lost" ? null : { commandId: s, createdAt: at(4) },
      terminal: (c) => ({ type: c === "s-t-stop" ? "interrupted" : "unknown-outcome", at: at(1) }),
      state: async (x) => { if (x.id === "t-err") throw new Error("Runner 问不到"); return { messages: [] }; },
    }), t.root, NOW);
    expect(added).toBe(4);
    const by = (id: string) => t.reports().find((m) => m.reportFor === id);
    expect(by("stop")?.report?.outcome).toBe("interrupted");
    expect(by("unk")?.report?.outcome).toBe("unknown");
    expect(by("gone")).toMatchObject({ report: { outcome: "failed" }, text: expect.stringContaining("不在了") });
    expect(by("lost")?.report?.outcome).toBe("cancelled");
    expect(by("err")).toBeUndefined();
    expect(by("old")).toBeUndefined();
  });
  test("升级前追加的那句没有命令身份：如实说分不清，不拿别的轮次充数", async () => {
    const t = thread(user, disp("d1", "t1", { mode: "follow" }));
    await sweepAssistantReports(deps(), t.root, NOW);
    expect(t.reports()[0]).toMatchObject({ report: { outcome: "unknown" }, text: expect.stringContaining("升级前") });
  });
  test("没有在途的派发：不碰会话和 journal", async () => {
    const t = thread(user);
    const boom = () => { throw new Error("不该被调用"); };
    expect(await sweepAssistantReports(deps({ tasks: boom }), t.root, NOW)).toBe(0);
  });
});

describe("回话送回它来的地方（origin）", () => {
  const roots: string[] = [];
  afterAll(() => { useAssistantOutboundForTest(null); for (const r of roots) rmSync(r, { recursive: true, force: true }); });
  const NOW = Date.UTC(2026, 10, 5, 1, 10), at = (min: number) => new Date(NOW - min * 60_000).toISOString();
  const lark: AssistantOrigin = { kind: "lark", chatId: "oc_dm", messageId: "om_1" };
  function thread(...msgs: AssistantMsg[]) {
    const root = mkdtempSync(join(tmpdir(), "ownward-assistant-")); roots.push(root);
    mkdirSync(join(root, "assistant"));
    writeFileSync(join(root, "assistant", "thread.jsonl"), msgs.map((m) => JSON.stringify(m)).join("\n") + "\n");
    return { root, read: () => parseThread(readFileSync(join(root, "assistant", "thread.jsonl"), "utf8")) };
  }
  /** 外发是 append 之后 fire-and-forget 的：用一个能等到的假通道；ok=false 模拟「没发到飞书」 */
  function capture(ok = true) {
    const calls: { origin: AssistantOrigin; m: AssistantMsg }[] = [];
    let wake: () => void = () => {};
    const next = () => new Promise<void>((r) => { wake = r; });
    useAssistantOutboundForTest(async (origin, m) => { calls.push({ origin, m }); wake(); return ok; });
    return { calls, next };
  }
  const deps: CommandDeps = {
    tasks: () => [{ id: "t1", task: "x", title: "标题", cwd: "/w", mode: "claude-bg", status: "running", project: "p", projectDir: "/w", startedAt: at(5) } as any],
    session: (t) => ({ id: `s-${t.id}` }), command: (_s, m) => ({ commandId: `c-${m}`, createdAt: at(4) }),
    terminal: () => ({ type: "completed", at: at(1) }), queued: () => false,
    state: async () => ({ messages: [{ role: "assistant", text: "结论", ts: at(2) }] }),
  };

  test("飞书来的那句：带回的结论也发回飞书（原样那条回话 + 它的 origin）；工作台来的不外发", async () => {
    const t = thread(
      { id: "u-lark", role: "user", text: "盯一下发布", ts: at(5), origin: lark },
      { id: "d-lark", role: "assistant", text: "交给它了", ts: at(5), replyTo: "u-lark", dispatch: { taskId: "t1", roleName: "voice-bot Owner", mode: "new" } },
      { id: "u-web", role: "user", text: "再看一个", ts: at(5) },
      { id: "d-web", role: "assistant", text: "交给它了", ts: at(5), replyTo: "u-web", dispatch: { taskId: "t1", roleName: "voice-bot Owner", mode: "new" } },
    );
    const out = capture(); const done = out.next();
    expect(await sweepAssistantReports(deps, t.root, NOW)).toBe(2);
    await done;
    expect(out.calls).toHaveLength(1);
    expect(out.calls[0].origin).toEqual(lark);
    expect(out.calls[0].m).toMatchObject({ role: "assistant", replyTo: "u-lark", reportFor: "d-lark", text: "结论", report: { taskId: "t1", outcome: "done" } });
  });

  test("重启补话：飞书来的、没下文的那句补一条「请重发」并发回去；工作台来的照旧留着 orphan；再跑一遍不重复", async () => {
    const t = thread(
      { id: "u-lark", role: "user", text: "盯一下发布", ts: at(5), origin: lark },
      { id: "u-web", role: "user", text: "再看一个", ts: at(5) },
      { id: "u-ok", role: "user", text: "已经有下文的", ts: at(5), origin: lark },
      { id: "a-ok", role: "assistant", text: "收到。", ts: at(5), replyTo: "u-ok" },
    );
    const out = capture();
    expect(await assistantRecoverOrphans(t.root)).toBe(1);
    expect(out.calls).toHaveLength(1);
    expect(out.calls[0].origin).toEqual(lark);
    expect(out.calls[0].m).toMatchObject({ replyTo: "u-lark", error: true, text: expect.stringContaining("重发") });
    const st = threadState(t.read(), new Set());
    expect(st.orphans).toEqual(["u-web"]);
    expect(await assistantRecoverOrphans(t.root)).toBe(0);
    expect(out.calls).toHaveLength(1);
  });

  test("重启补话没发到飞书：不记成有下文，orphan 原样留着，下次重启再试", async () => {
    const t = thread({ id: "u-lark", role: "user", text: "盯一下发布", ts: at(5), origin: lark });
    const out = capture(false);
    expect(await assistantRecoverOrphans(t.root)).toBe(0);
    expect(out.calls).toHaveLength(1);
    expect(t.read()).toHaveLength(1);
    expect(threadState(t.read(), new Set()).orphans).toEqual(["u-lark"]);
    useAssistantOutboundForTest(async () => { throw new Error("lark-cli 炸了"); });
    expect(await assistantRecoverOrphans(t.root)).toBe(0);
    expect(t.read()).toHaveLength(1);
  });
});

describe("长材料（2026-11-05 用户点名）：不拒收，引擎看节选，指令按原文照转", () => {
  const long = "需求文档。".repeat(1200); // 6000 字
  test("plannerView：短的原样；长的只给头 2500 + 尾 500 并说明原文完整交给角色", () => {
    expect(plannerView("改一下登录页")).toBe("改一下登录页");
    const v = plannerView(long);
    expect(v.length).toBeLessThan(3400);
    expect(v.startsWith(long.slice(0, 2500))).toBe(true);
    expect(v).toContain(`原文共 ${long.length} 字`);
    expect(v).toContain("不要改写");
  });
  test("verbatimForLong：dispatch / follow / ask 的 instruction 换成原文；reply 不动；短的不动", () => {
    const role = { id: "r1", name: "A", dir: "/x" } as any, task = { id: "t1", title: "T", roleId: "r1", roleName: "A", project: "p" } as any;
    expect((verbatimForLong({ kind: "dispatch", role, instruction: "引擎改写的短句", reply: "" }, long) as any).instruction).toBe(long);
    expect((verbatimForLong({ kind: "follow", task, instruction: "改写", reply: "" }, long) as any).instruction).toBe(long);
    expect((verbatimForLong({ kind: "ask", options: [{ roleId: "r1", name: "A" }], instruction: "改写", reply: "谁来？" }, long) as any).instruction).toBe(long);
    expect(verbatimForLong({ kind: "reply", reply: "好" } as any, long)).toEqual({ kind: "reply", reply: "好" });
    expect((verbatimForLong({ kind: "dispatch", role, instruction: "引擎改写的短句", reply: "" }, "短话") as any).instruction).toBe("引擎改写的短句");
  });
  test("原文照转不算模型改写（红线 4 的 modelInput 不打）", () => {
    expect(isModelWritten(long, long)).toBe(false);
    expect(LONG_TEXT).toBeLessThan(MAX_TEXT);
  });
});

describe("界面 payload 截断（评审 W10-S）", () => {
  test("超过 PAYLOAD_TEXT 的正文 / 选角色卡 instruction 只给开头并注明原文字数；短的原对象不变", () => {
    const long = "文".repeat(PAYLOAD_TEXT + 100);
    const m: AssistantMsg = { id: "u1", role: "user", text: long, ts: "2026-11-05T00:00:00Z" };
    const c = clipPayload(m);
    const edge = clipPayload({ ...m, text: "文".repeat(PAYLOAD_TEXT - 1) + "😀" });
    expect(edge.text).not.toMatch(/[\uD800-\uDFFF]/u);
    expect(c.text.length).toBeLessThan(long.length);
    expect(c.text).toContain(`原文共 ${long.length} 字`);
    const ask: AssistantMsg = { id: "a1", role: "assistant", text: "谁来？", ts: "2026-11-05T00:00:01Z", replyTo: "u1", ask: { options: [{ roleId: "r", name: "R" }], instruction: long } };
    expect(clipPayload(ask).ask!.instruction).toContain("已完整交给角色");
    const short: AssistantMsg = { id: "u2", role: "user", text: "短", ts: "2026-11-05T00:00:02Z" };
    expect(clipPayload(short)).toBe(short);
  });
});

describe("重发用原文（W10-M：界面拿到的是截短版，重发不能把截短版当成新的一句）", () => {
  const roots: string[] = [];
  afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
  const seed = (msgs: AssistantMsg[]) => {
    const root = mkdtempSync(join(tmpdir(), "ownward-assistant-resend-")); roots.push(root);
    mkdirSync(join(root, "assistant"), { recursive: true });
    writeFileSync(join(root, "assistant", "thread.jsonl"), msgs.map((m) => JSON.stringify(m)).join("\n") + "\n");
    return root;
  };
  const long = "长".repeat(PAYLOAD_TEXT) + "尾巴在这里";
  const ts = "2026-11-05T00:00:00Z";

  test("带 resendOf：用线程里那句的全文，客户端带来的截短版不算数", () => {
    const root = seed([{ id: "u1", role: "user", text: long, ts }]);
    const clipped = clipPayload({ id: "u1", role: "user", text: long, ts }).text;
    expect(clipped).not.toBe(long);
    expect(textForSend(clipped, "u1", root)).toBe(long);
  });
  test("老版本 App 不带 resendOf、原样回传截短版：逐字对上某句的截短版就换回原文", () => {
    const root = seed([{ id: "u1", role: "user", text: long, ts }]);
    expect(textForSend(clipPayload({ id: "u1", role: "user", text: long, ts }).text, undefined, root)).toBe(long);
  });
  test("对不上的照原样发：resendOf 找不到、短消息、改过一个字的截短版", () => {
    const root = seed([{ id: "u1", role: "user", text: long, ts }, { id: "a1", role: "assistant", text: long, ts, replyTo: "u1" }]);
    expect(textForSend("  短话  ", "nope", root)).toBe("短话");
    expect(textForSend("短话", undefined, root)).toBe("短话");
    const edited = clipPayload({ id: "u1", role: "user", text: long, ts }).text.replace("长", "短");
    expect(textForSend(edited, undefined, root)).toBe(edited);
    // resendOf 只认 user：指到 assistant 那条不换
    expect(textForSend("x", "a1", root)).toBe("x");
  });
});

describe("Ownward 主会话（session 模式）：一轮到终态 → 主对话里的回话", () => {
  const roots: string[] = [];
  afterAll(() => { useAssistantOutboundForTest(null); for (const r of roots) rmSync(r, { recursive: true, force: true }); });
  const NOW = Date.UTC(2026, 10, 6, 1, 10), at = (min: number) => new Date(NOW - min * 60_000).toISOString();
  const org = { id: "org-1", kind: "org-main", task: "Ownward 主会话", cwd: "/vault", mode: "claude-bg", status: "exited", project: "vault", projectDir: "/vault", startedAt: at(60) } as any;
  const t1 = { id: "t1", task: "修排序", title: "派发弹窗排序", roleId: "owner-internal", roleName: "ownward Owner", project: "internal", cwd: "/w", mode: "claude-bg", status: "running", projectDir: "/w", startedAt: at(4) } as any;
  const t2 = { ...t1, id: "t2", roleId: "owner-voice-bot", roleName: "voice-bot Owner", project: "voice-bot", title: "盯发布" };
  function thread(...msgs: AssistantMsg[]) {
    const root = mkdtempSync(join(tmpdir(), "ownward-assistant-org-")); roots.push(root);
    mkdirSync(join(root, "assistant"));
    writeFileSync(join(root, "assistant", "thread.jsonl"), msgs.map((m) => JSON.stringify(m)).join("\n") + "\n");
    return { root, read: () => parseThread(readFileSync(join(root, "assistant", "thread.jsonl"), "utf8")) };
  }
  const req = (id: string, userMsgId: string, extra: Record<string, unknown> = {}) => ({ id, roleId: "owner-internal", mainTaskId: "org-1", kind: "start" as const, text: "x", at: at(3), userMsgId, ...extra });
  const deps = (over: Partial<CommandDeps> = {}): CommandDeps => ({
    tasks: () => [org, t1, t2], session: (t) => ({ id: `s-${t.id}` }), command: (_s, m) => ({ commandId: `c-${m}`, createdAt: at(4) }),
    terminal: () => ({ type: "completed", at: at(1) }), queued: () => false,
    state: async () => ({ messages: [{ role: "assistant", text: "查了一下，交给 ownward Owner 了", ts: at(2) }] }), ...over,
  });

  describe("orgTurnReplies（纯函数）", () => {
    const done = { outcome: "done" as const, report: "交给两位了" };
    test("没派活：一条纯文字", () => {
      const out = orgTurnReplies("u1", { outcome: "done", report: "现在是这么实现的……" }, [], [t1], NOW);
      expect(out).toHaveLength(1);
      expect(out[0]).toMatchObject({ role: "assistant", replyTo: "u1", text: "现在是这么实现的……" });
      expect(out[0].dispatch).toBeUndefined();
    });
    test("派了两个：两条各带一张卡，第一条带正文；卡上有 requestId，追加的带命令身份；别的句子、没开出来的不出卡", () => {
      const out = orgTurnReplies("u1", done, [
        req("q1", "u1", { taskId: "t1", mutationId: "dispatch:t1" }),
        req("q2", "u1", { kind: "continue", taskId: "t2", mutationId: "main:q2", roleId: "owner-voice-bot" }),
        req("q3", "u-other", { taskId: "t1" }),
        req("q4", "u1"),
      ] as any, [t1, t2], NOW);
      expect(out).toHaveLength(2);
      expect(out[0]).toMatchObject({ text: "交给两位了", dispatch: { taskId: "t1", roleId: "owner-internal", roleName: "ownward Owner", project: "internal", mode: "new", requestId: "q1" } });
      expect(out[0].dispatch!.mutationId).toBeUndefined();
      expect(out[1]).toMatchObject({ text: "追加到「盯发布」", dispatch: { taskId: "t2", mode: "follow", mutationId: "main:q2", requestId: "q2" } });
      expect(out.every((m) => m.replyTo === "u1" && !m.error)).toBe(true);
    });
    test("派完没说话就收尾：不报失败，用卡兜住", () => {
      const out = orgTurnReplies("u1", { outcome: "failed", report: NO_CONCLUSION }, [req("q1", "u1", { taskId: "t1" })] as any, [t1], NOW);
      expect(out).toHaveLength(1);
      expect(out[0]).toMatchObject({ text: "交给 ownward Owner 了", dispatch: { taskId: "t1" } });
      expect(out[0].error).toBeUndefined();
    });
    test("失败 / 被停 / 未知：先一条 error 说原因；派出去的照样出卡", () => {
      const f = orgTurnReplies("u1", { outcome: "failed", report: "没办成：撞到限流" }, [req("q1", "u1", { taskId: "t1" })] as any, [t1], NOW);
      expect(f.map((m) => [m.text, !!m.error, m.dispatch?.taskId])).toEqual([["没办成：撞到限流", true, undefined], ["交给 ownward Owner 了", false, "t1"]]);
      expect(orgTurnReplies("u1", { outcome: "interrupted", report: "这一轮被人停掉了，没有结论。" }, [], [], NOW)).toMatchObject([{ error: true, text: expect.stringContaining("停掉") }]);
      expect(orgTurnReplies("u1", { outcome: "failed", report: NO_CONCLUSION }, [], [], NOW)).toMatchObject([{ error: true, text: NO_CONCLUSION }]);
    });
  });

  test("重启后找回在途、按命令终态投影；派发卡的结论从台账带回，只带一次；在途期间不算 orphan", async () => {
    const t = thread({ id: "u1", role: "user", text: "修一下派发弹窗排序", ts: at(5) });
    appendLedger({ ev: "requested", ...req("q1", "u1") }, t.root);
    appendLedger({ ev: "task", id: "q1", taskId: "t1", mutationId: "dispatch:t1", at: at(3) }, t.root);
    // 还在跑：找回来、不出回话、不是 orphan
    const running = deps({ terminal: () => null });
    expect(await recoverOrgPending(running, t.root, NOW)).toBe(1);
    expect(await assistantRecoverOrphans(t.root, running)).toBe(0);
    expect(await sweepAssistantReports(running, t.root, NOW)).toBe(0);
    expect(t.read()).toHaveLength(1);
    // 到终态：一条带正文和卡
    expect(await sweepAssistantReports(deps(), t.root, NOW)).toBe(1);
    const card = t.read()[1];
    expect(card).toMatchObject({ replyTo: "u1", text: "查了一下，交给 ownward Owner 了", dispatch: { taskId: "t1", requestId: "q1", mode: "new" } });
    expect(threadState(t.read(), new Set()).orphans).toEqual([]);
    // 任务的结论：台账没写 reported 之前不带；不自己再判一遍（command 不该被问到 dispatch:t1）
    const asked: string[] = [];
    expect(await sweepAssistantReports(deps({ command: (_s, m) => { asked.push(m); return null; } }), t.root, NOW)).toBe(0);
    expect(asked).toEqual([]);
    appendLedger({ ev: "reported", id: "q1", outcome: "done", report: "改好了，PR #12", truncated: true, title: "派发弹窗排序", at: at(0.5) }, t.root);
    expect(await sweepAssistantReports(deps(), t.root, NOW)).toBe(1);
    expect(await sweepAssistantReports(deps(), t.root, NOW)).toBe(0);
    expect(t.read()[2]).toMatchObject({ reportFor: card.id, replyTo: "u1", text: "改好了，PR #12", report: { taskId: "t1", roleName: "ownward Owner", project: "internal", outcome: "done", truncated: true } });
  });

  test("两张卡并发重启恢复：分别从绑定会话投影回各自的消息", async () => {
    const t = thread({ id: "u1", role: "user", text: "默认", ts: at(5) },
      { id: "u2", role: "user", text: "默认已切换", engineScope: "default:2026-11-06", engine: { provider: "claude", model: "sonnet" }, ts: at(5) });
    const local = { ...org, id: "local", orgCardKey: JSON.stringify(["default:2026-11-06", "claude", "sonnet", ""]) };
    const d = deps({ tasks: () => [org, local],
      command: (session, mid) => session === (mid === "assistant:u1" ? "s-org-1" : "s-local") ? { commandId: mid, createdAt: at(4) } : null,
      state: async (task) => ({ messages: [{ role: "assistant", text: task.id, ts: at(2) }] }),
    });
    expect(await recoverOrgPending(d, t.root, NOW)).toBe(2);
    expect(await sweepOrgMainTurns(d, t.root, NOW)).toBe(2);
    expect(t.read().slice(-2).map((row) => [row.replyTo, row.text])).toEqual([["u1", org.id], ["u2", local.id]]);
  });

  test("这一轮失败：也有一条带原因的回话（规则 9），飞书来的照常送回", async () => {
    const lark: AssistantOrigin = { kind: "lark", chatId: "oc_dm", messageId: "om_9" };
    const t = thread({ id: "u9", role: "user", text: "看下 CI", ts: at(5), origin: lark });
    const sent: AssistantMsg[] = [];
    useAssistantOutboundForTest(async (_o, m) => { sent.push(m); return true; });
    const d = deps({ terminal: () => ({ type: "failed", at: at(1) }), state: async () => ({ messages: [{ role: "system", name: "error", text: "撞到限流", ts: at(2) }] }) });
    await recoverOrgPending(d, t.root, NOW);
    expect(await sweepOrgMainTurns(d, t.root, NOW)).toBe(1);
    expect(t.read()[1]).toMatchObject({ replyTo: "u9", error: true, text: "没办成：撞到限流" });
    await Bun.sleep(10);
    expect(sent.map((m) => m.replyTo)).toEqual(["u9"]);
  });

  test("没下发（被撤回 / /new 清掉）：不再在途；工作台来的留着 orphan 让人重发，飞书来的补一句请重发", async () => {
    const lark: AssistantOrigin = { kind: "lark", chatId: "oc_dm", messageId: "om_8" };
    const t = thread({ id: "uw", role: "user", text: "a", ts: at(5) }, { id: "ul", role: "user", text: "b", ts: at(5), origin: lark });
    useAssistantOutboundForTest(async () => true);
    let queued = true;
    const d = deps({ queued: () => queued, command: () => null });
    expect(await recoverOrgPending(d, t.root, NOW)).toBe(2);
    queued = false;
    expect(await sweepOrgMainTurns(d, t.root, NOW)).toBe(1);
    const msgs = t.read();
    expect(msgs[2]).toMatchObject({ replyTo: "ul", error: true, text: expect.stringContaining("请重发") });
    expect(threadState(msgs, new Set()).orphans).toEqual(["uw"]);
    expect(await sweepOrgMainTurns(d, t.root, NOW)).toBe(0);
  });

  test("没有主会话 / 找不到命令的不找回：照今天的 orphan", async () => {
    const t = thread({ id: "u1", role: "user", text: "a", ts: at(5) });
    expect(await recoverOrgPending(deps({ tasks: () => [t1] }), t.root, NOW)).toBe(0);
    expect(await recoverOrgPending(deps({ command: () => null }), t.root, NOW)).toBe(0);
    expect(await sweepOrgMainTurns(deps(), t.root, NOW)).toBe(0);
  });

  test("不是那句 user 主回合里派的活（迟到答复引出的补充轮 / 不是用户的话引起的）：补一张卡，结论照常带回；主回合没收尾的等它", async () => {
    const t = thread({ id: "u1", role: "user", text: "a", ts: at(9) }, { id: "a1", role: "assistant", text: "先问问角色", ts: at(8), replyTo: "u1" }, { id: "u2", role: "user", text: "b", ts: at(5) });
    appendLedger({ ev: "requested", ...req("q5", "u1"), taskId: "t1", mutationId: "dispatch:t1" }, t.root);
    appendLedger({ ev: "requested", ...req("q6", ""), userMsgId: undefined, taskId: "t2", mutationId: "dispatch:t2", roleId: "owner-voice-bot" } as any, t.root);
    appendLedger({ ev: "requested", ...req("q7", "u2"), taskId: "t1", mutationId: "dispatch:t1" }, t.root);
    const d = deps({ terminal: () => null });
    expect(await sweepAssistantReports(d, t.root, NOW)).toBe(2);
    const cards = t.read().filter((m) => m.dispatch);
    expect(cards.map((m) => [m.dispatch!.requestId, m.replyTo ?? null])).toEqual([["q5", "u1"], ["q6", null]]);
    expect(await sweepAssistantReports(d, t.root, NOW)).toBe(0);
    appendLedger({ ev: "reported", id: "q6", outcome: "done", report: "发布正常", at: at(0.5) }, t.root);
    expect(await sweepAssistantReports(d, t.root, NOW)).toBe(1);
    expect(t.read().find((m) => m.report)).toMatchObject({ reportFor: cards[1].id, text: "发布正常" });
  });

  test("/api/assistant：多 mode（实际生效的路径）与 activity（了解情况台账）", () => {
    const s = assistantState();
    expect(["session", "simple"]).toContain(s.mode);
    expect(Array.isArray(s.activity)).toBe(true);
  });
});

describe("主助手开新对话（assistantNew）", () => {
  const { cfg } = require("./util.ts");
  const roots: string[] = [];
  afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
  const run = async (mode: "session" | "simple", fn: (root: string) => Promise<void>) => {
    const saved = { assistant: cfg.assistant, architecture: cfg.architecture };
    cfg.assistant = { ...(cfg.assistant ?? {}), mode };
    const root = mkdtempSync(join(tmpdir(), "ownward-assistant-new-")); roots.push(root);
    try { await fn(root); } finally { cfg.assistant = saved.assistant; cfg.architecture = saved.architecture; }
  };
  test("/new、/clear 认作开新对话；别的不算", async () => {
    const { isNewConversationCommand } = await import("./assistant.ts");
    expect(["/new", " /clear ", "/NEW"].map(isNewConversationCommand)).toEqual([true, true, true]);
    expect(["/new 一下", "new", "/compact", 3].map(isNewConversationCommand)).toEqual([false, false, false, false]);
  });
  test("主会话这一轮在跑：不重开、不插分隔线", async () => run("session", async (root) => {
    const { assistantNew, readThread } = await import("./assistant.ts");
    let resets = 0;
    const r = await assistantNew(undefined, { orgBusy: async () => true, resetOrg: async () => { resets++; } }, root);
    expect(r.ok).toBe(false); expect(r.msg).toContain("还在处理"); expect(resets).toBe(0); expect(readThread(root)).toEqual([]);
  }));
  test("空闲：主会话重开一次 + 插一条分隔线；紧接着再点不重复", async () => run("session", async (root) => {
    const { assistantNew, readThread } = await import("./assistant.ts");
    let resets = 0; const deps = { orgBusy: async () => false, resetOrg: async () => { resets++; } };
    expect((await assistantNew(undefined, deps, root)).ok).toBe(true);
    expect(readThread(root)).toMatchObject([{ role: "assistant", divider: true }]);
    expect(await assistantNew(undefined, deps, root)).toMatchObject({ ok: true, msg: "已经是新对话了" });
    expect(resets).toBe(1); expect(readThread(root)).toHaveLength(1);
  }));
  test("主会话没能重开：照实说，不插分隔线（界面不能假装已经是新的）", async () => run("session", async (root) => {
    const { assistantNew, readThread } = await import("./assistant.ts");
    const r = await assistantNew(undefined, { orgBusy: async () => false, resetOrg: async () => { throw new Error("runner down"); } }, root);
    expect(r).toMatchObject({ ok: false }); expect(r.msg).toContain("runner down"); expect(readThread(root)).toEqual([]);
  }));
  test("simple 模式没有主会话：只插分隔线", async () => run("simple", async (root) => {
    const { assistantNew, readThread } = await import("./assistant.ts");
    let touched = 0;
    const r = await assistantNew(undefined, { orgBusy: async () => { touched++; return true; }, resetOrg: async () => { touched++; } }, root);
    expect(r.ok).toBe(true); expect(touched).toBe(0); expect(readThread(root)[0]?.divider).toBe(true);
  }));
});

describe("一件事一张卡：线程根归一与续接协议", () => {
  test("extractThreadTag / resolveCurrentThreadRoot：剥离回复末尾标记、只认当前对话段真实卡片，跨分隔线与捏造 id 不认", async () => {
    const { extractThreadTag, resolveAnswers, resolveCurrentThreadRoot, resolveThreadRoot } = await import("./assistant.ts");
    expect(extractThreadTag("方案对味，可以开始改。\n\n<!-- thread:mx2q5xq9-dwxeh -->")).toEqual({
      text: "方案对味，可以开始改。",
      threadId: "mx2q5xq9-dwxeh",
    });
    expect(extractThreadTag("普通回答")).toEqual({ text: "普通回答" });

    const ask = { id: "ask-1", modelInput: true as const, questions: [{ id: "q1", question: "范围？", options: [{ label: "网页", description: "仅网页" }, { label: "三端", description: "全部" }] }] };
    const all: AssistantMsg[] = [
      { id: "old-1", role: "user", text: "旧对话的事", ts: "2026-11-30T01:00:00Z" },
      { id: "old-a", role: "assistant", text: "旧回复", ts: "2026-11-30T01:00:05Z", replyTo: "old-1" },
      { id: "div", role: "assistant", text: "—— 新对话 ——", ts: "2026-11-30T02:00:00Z", divider: true },
      { id: "u-fold", role: "user", text: "手头事项收进左栏做二级折叠？", ts: "2026-11-30T03:00:00Z" },
      { id: "a-fold", role: "assistant", text: "建议轻量二级折叠，对味说一声就改", ts: "2026-11-30T03:01:00Z", replyTo: "u-fold", askUser: ask },
      { id: "u-cont", role: "user", text: "可以开始改", ts: "2026-11-30T03:10:00Z", threadId: "u-fold" },
    ];
    expect(resolveThreadRoot(all, "u-cont")).toBe("u-fold");
    expect(resolveCurrentThreadRoot(all, "u-fold", "u-next")).toBe("u-fold");
    expect(resolveCurrentThreadRoot(all, "old-1", "u-next")).toBeUndefined();   // /new 之前的旧卡不允许模型自动串过去
    expect(resolveCurrentThreadRoot(all, "made-up", "u-next")).toBeUndefined(); // 模型编造的 id 丢弃
    const ans = resolveAnswers(all, { askId: "ask-1", picks: [{ id: "q1", labels: ["三端"] }] });
    expect(ans).toMatchObject({ ok: true, threadId: "u-fold" });
  });

  test("orgTurnReplies：显式 threadId、dispatch_task(thread_id)、follow_task 同任务、纯文字 <!-- thread:id --> 全部归入原卡片根", () => {
    const NOW = Date.UTC(2026, 10, 30, 7);
    const taskFold = { id: "t-fold", task: "左栏二级折叠", title: "左栏二级折叠", roleId: "owner-internal", roleName: "ownward Owner", project: "internal", cwd: "/w", mode: "claude-bg", status: "running", projectDir: "/w", startedAt: "2026-11-30T06:48:00Z" } as any;
    const taskIcon = { ...taskFold, id: "t-icon", title: "绘制新版图标" };
    const base: AssistantMsg[] = [
      { id: "u-fold", role: "user", text: "手头事项和事项库有啥区别，放侧边栏加二级分类更丝滑？", ts: "2026-11-30T03:45:00Z" },
      { id: "a-fold", role: "assistant", text: "轻量二级折叠方案……对味说一声就改", ts: "2026-11-30T03:53:00Z", replyTo: "u-fold" },
      { id: "u-icon", role: "user", text: "绘制新版图标", ts: "2026-11-30T04:00:00Z" },
      { id: "a-icon", role: "assistant", text: "交给 ownward Owner", ts: "2026-11-30T04:01:00Z", replyTo: "u-icon", dispatch: { taskId: "t-icon", roleName: "ownward Owner", mode: "new" } },
      { id: "u-go", role: "user", text: "可以开始改", ts: "2026-11-30T06:39:00Z" },
      { id: "u-pick-icon", role: "user", text: "图标选方案 A", ts: "2026-11-30T06:50:00Z" },
      { id: "u-qa", role: "user", text: "二级折叠超过 20 个项目怎么排？", ts: "2026-11-30T06:55:00Z" },
    ];
    // 1) 底部裸发「可以开始改」，dispatch_task 带 thread_id=u-fold
    const r1 = orgTurnReplies("u-go", { outcome: "done", report: "已开任务交给 ownward Owner" }, [
      { id: "q1", roleId: "owner-internal", mainTaskId: "org-1", kind: "start", text: "二级折叠", at: "2026-11-30T06:40:00Z", userMsgId: "u-go", threadId: "u-fold", taskId: "t-fold" },
    ], [taskFold], NOW, [], undefined, base);
    expect(r1[0]).toMatchObject({ replyTo: "u-go", threadId: "u-fold", dispatch: { taskId: "t-fold" } });

    // 2) 底部裸发「图标选方案 A」，follow_task 指向 t-icon（未传 threadId 也自动对上 u-icon）
    const r2 = orgTurnReplies("u-pick-icon", { outcome: "done", report: "已追加到图标任务" }, [
      { id: "q2", roleId: "owner-internal", mainTaskId: "org-1", kind: "continue", text: "落方案 A", at: "2026-11-30T06:51:00Z", userMsgId: "u-pick-icon", taskId: "t-icon", mutationId: "main:q2" },
    ], [taskIcon], NOW, [], undefined, base);
    expect(r2[0]).toMatchObject({ replyTo: "u-pick-icon", threadId: "u-icon", dispatch: { taskId: "t-icon", mode: "follow" } });

    // 3) 纯文字追问带 <!-- thread:u-fold -->：剥掉标记，回话挂 threadId=u-fold
    const r3 = orgTurnReplies("u-qa", { outcome: "done", report: "按活跃时间倒序展示，支持搜索过滤。\n<!-- thread:u-fold -->" }, [], [], NOW, [], undefined, base);
    expect(r3[0]).toMatchObject({ replyTo: "u-qa", threadId: "u-fold", text: "按活跃时间倒序展示，支持搜索过滤。" });
    expect(r3[0].text).not.toContain("thread:");
  });

  test("setThreadArchived：收口与放回案头持久化，拒绝非法 ID", () => {
    const root = mkdtempSync(join(tmpdir(), "ownward-arch-"));
    try {
      expect(readArchivedThreads(root)).toEqual({});
      expect(setThreadArchived("../bad", true, root).ok).toBe(false);
      const r1 = setThreadArchived("u-fold", true, root);
      expect(r1.ok).toBe(true);
      expect(r1.archived).toBe(true);
      expect(readArchivedThreads(root)["u-fold"]).toBe(r1.archivedAt);
      const r2 = setThreadArchived("u-fold", false, root);
      expect(r2.ok).toBe(true);
      expect(r2.archived).toBe(false);
      expect(readArchivedThreads(root)).toEqual({});
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("threadInheritedEngine：带 threadId 续聊未显式换引擎时，沿用该卡专属引擎与会话键，不覆盖默认日切卡", () => {
    const all: AssistantMsg[] = [
      { id: "u-custom", role: "user", text: "巡检改版", ts: "2026-12-04T16:32:52Z", engine: { provider: "agy", model: "gemini-4-neon", effort: "xhigh" } },
      { id: "a-custom", role: "assistant", text: "出错了", ts: "2026-12-04T16:34:55Z", replyTo: "u-custom", error: true },
      { id: "u-default", role: "user", text: "日常问答", ts: "2026-12-04T10:00:00Z", engine: { provider: "agy", model: "gemini-4-neon" }, engineScope: "default:2026-12-04" },
      { id: "u-plain", role: "user", text: "无显式引擎", ts: "2026-12-04T11:00:00Z" },
    ];
    expect(threadInheritedEngine(all, "u-custom")).toEqual({
      engine: { provider: "agy", model: "gemini-4-neon", effort: "xhigh" },
      engineScope: "u-custom",
    });
    expect(threadInheritedEngine(all, "u-default")).toBeNull();
    expect(threadInheritedEngine(all, "u-plain")).toBeNull();

    // 后续轮次若显式切了卡内引擎，再下一轮沿用最新切换的引擎
    const switched: AssistantMsg[] = [
      ...all,
      { id: "u-custom-2", role: "user", text: "换 claude 接着聊", ts: "2026-12-04T16:36:00Z", threadId: "u-custom", engine: { provider: "claude", model: "opus" } },
    ];
    expect(threadInheritedEngine(switched, "u-custom")).toEqual({
      engine: { provider: "claude", model: "opus" },
      engineScope: "u-custom",
    });
  });

  test("assistantState 投影只读隐藏历史常规定时播报与草稿卡（不删磁盘），保留异常/告警、显式 main 汇报与用户事卡", () => {
    const root = mkdtempSync(join(tmpdir(), "ownward-shift-filter-"));
    try {
      mkdirSync(join(root, "assistant"), { recursive: true });
      const lines: AssistantMsg[] = [
        { id: "u-1", role: "user", text: "多 Agent 协作室设计", ts: "2026-12-04T10:00:00.000Z" },
        { id: "a-1", role: "assistant", text: "已完成调研", ts: "2026-12-04T10:05:00.000Z", replyTo: "u-1" },
        {
          id: "sh-routine-1",
          role: "assistant",
          ts: "2026-12-05T02:15:00.000Z",
          text: "### 🔔 定时播报 · 记忆整理员（个人） | 每日个人归档与记忆候选\n已完成 2026-12-04 个人范围每日归档。",
        },
        {
          id: "sh-draft-1",
          role: "assistant",
          ts: "2026-12-05T02:20:00.000Z",
          text: "### 📋 日会周表草稿 · 2026-12-04\n> 2 处空栏待填\n\n### 2026-12-04（周五）结果\n\n[在今日页预览并确认写入](http://127.0.0.1:4517/?tab=today&draft=work-daily-curator%3A2026-12-04)",
        },
        {
          id: "sh-old-err",
          role: "assistant",
          ts: "2026-12-05T02:25:00.000Z",
          text: "### ⚠️ 定时异常 · 记忆整理员（工作）\n拉取飞书文档超时",
        },
        {
          id: "sh-main-1",
          role: "assistant",
          ts: "2026-12-05T02:30:00.000Z",
          text: "### ⏱️ 定时汇报 · 20分钟后复查发布\n线上健康度 100%。",
        },
        {
          id: "git-1",
          role: "assistant",
          ts: "2026-12-05T03:00:00.000Z",
          text: "### 🧹 Git 清理提醒：1 个仓库未提交/未推送",
        },
      ];
      writeFileSync(join(root, "assistant", "thread.jsonl"), lines.map((x) => JSON.stringify(x)).join("\n") + "\n");
      const newAlert = appendAssistantNotice("⚠️ 定时告警 · 线上探针\n错误率突破 5%", root, {
        error: true,
        shift: { jobId: "probe", jobName: "线上探针", taskId: "20261205-err1", status: "alert" },
      });

      expect(isRoutineShiftNotice(lines[2]!)).toBe(true);
      expect(isRoutineShiftNotice(lines[3]!)).toBe(true);
      expect(isRoutineShiftNotice(lines[4]!)).toBe(false);
      expect(isRoutineShiftNotice(lines[5]!)).toBe(false);
      expect(isRoutineShiftNotice(lines[6]!)).toBe(false);
      expect(isRoutineShiftNotice(newAlert)).toBe(false);

      // 磁盘原始记录完好无损，不删除任何历史行
      expect(readThread(root).map((m) => m.id)).toEqual([
        "u-1", "a-1", "sh-routine-1", "sh-draft-1", "sh-old-err", "sh-main-1", "git-1", newAlert.id,
      ]);

      // assistantState 投影自动隐藏两条历史常规定时播报，保留其余所有事卡与异常卡，并对历史 shift.status="alert" 剥离误标 error 与重复首行标题
      const st = assistantState(200, root);
      expect(st.messages.map((m) => m.id)).toEqual(["u-1", "a-1", "sh-old-err", "sh-main-1", "git-1", newAlert.id]);
      expect(st.messages.at(-1)).toMatchObject({
        id: newAlert.id,
        text: "错误率突破 5%",
        shift: { jobId: "probe", jobName: "线上探针", taskId: "20261205-err1", status: "alert" },
      });
      expect(st.messages.at(-1)?.error).toBeUndefined();

      // 真正的 shift.status="error" 保留 error: true，同样剥离重复前缀标题行
      const realErr = appendAssistantNotice("⚠️ 定时异常 · 线上探针\nCLI 连接超时", root, {
        error: true,
        shift: { jobId: "probe", jobName: "线上探针", taskId: "20261205-err2", status: "error" },
      });
      const st2 = assistantState(200, root);
      expect(st2.messages.at(-1)).toMatchObject({
        id: realErr.id,
        error: true,
        text: "CLI 连接超时",
        shift: { jobId: "probe", jobName: "线上探针", taskId: "20261205-err2", status: "error" },
      });

      // 过滤发生在 limit 裁剪之前：常规播报不挤占最近窗口名额
      expect(filterRoutineShiftNotices(lines).map((m) => m.id)).toEqual(["u-1", "a-1", "sh-old-err", "sh-main-1", "git-1"]);
      expect(assistantState(4, root).messages.map((m) => m.id)).toEqual(["sh-main-1", "git-1", newAlert.id, realErr.id]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("主动提醒卡（无 user 首问，如 Git 清理提醒 / Shift 告警）：resolveThreadRoot 与 orgTurnReplies 支持原卡续聊归并，仍拒绝孤立 replyTo", async () => {
    const { orgTurnReplies, resolveCurrentThreadRoot, resolveThreadRoot } = await import("./assistant.ts");
    const NOW = Date.UTC(2026, 11, 11, 15, 30);
    const taskClean = { id: "t-clean", task: "清理已合分支", title: "清理已合分支", roleId: "owner-internal", roleName: "ownward Owner", project: "internal", cwd: "/w", mode: "claude-bg", status: "running", projectDir: "/w", startedAt: "2026-12-11T15:30:00Z" } as any;
    const all: AssistantMsg[] = [
      { id: "old-git", role: "assistant", text: "### 🧹 Git 清理提醒：旧提醒", ts: "2026-12-10T15:00:00Z" },
      { id: "div", role: "assistant", text: "—— 新对话 ——", ts: "2026-12-11T01:00:00Z", divider: true },
      { id: "git-1", role: "assistant", text: "### 🧹 Git 清理提醒：30 个仓库未提交/未推送 · 10 个残留 Worktree", ts: "2026-12-11T15:00:00Z" },
      { id: "sh-err", role: "assistant", text: "CLI 连接超时", error: true, shift: { jobId: "probe", jobName: "线上探针", taskId: "t-probe", status: "error" }, ts: "2026-12-11T15:05:00Z" },
      { id: "a-orphan", role: "assistant", replyTo: "u-missing", text: "孤立回复", ts: "2026-12-11T15:06:00Z" },
      { id: "u-clean", role: "user", text: "帮我派对应角色清理已合分支", ts: "2026-12-11T15:20:00Z", threadId: "git-1" },
      { id: "a-clean", role: "assistant", replyTo: "u-clean", threadId: "git-1", text: "好的，已安排清理。", ts: "2026-12-11T15:21:00Z" },
      { id: "u-tag", role: "user", text: "把刚才那个 Git 提醒里的 worktree 也删了", ts: "2026-12-11T15:25:00Z" },
    ];

    // 主动提醒卡（含普通提醒、Shift 异常卡与跨分隔线显式续聊）均可解析为合法根；孤立 replyTo 仍拒绝
    expect(resolveThreadRoot(all, "git-1")).toBe("git-1");
    expect(resolveThreadRoot(all, "sh-err")).toBe("sh-err");
    expect(resolveThreadRoot(all, "u-clean")).toBe("git-1");
    expect(resolveThreadRoot(all, "a-clean")).toBe("git-1");
    expect(resolveThreadRoot(all, "old-git")).toBe("old-git");
    expect(resolveCurrentThreadRoot(all, "git-1", "u-next")).toBe("git-1");
    expect(resolveCurrentThreadRoot(all, "old-git", "u-next")).toBeUndefined();
    expect(resolveThreadRoot(all, "a-orphan")).toBeUndefined();
    expect(resolveThreadRoot(all, "div")).toBeUndefined();

    // 1) 从 Git 清理提醒卡点「接着说」并派发任务：回话与派发卡均挂 threadId=git-1
    const rDispatch = orgTurnReplies("u-clean", { outcome: "done", report: "已派给 ownward Owner 清理已合分支" }, [
      { id: "q-clean", roleId: "owner-internal", mainTaskId: "org-1", kind: "start", text: "清理已合分支", at: "2026-12-11T15:20:10Z", userMsgId: "u-clean", threadId: "git-1", taskId: "t-clean" },
    ], [taskClean], NOW, [], undefined, all);
    expect(rDispatch[0]).toMatchObject({ replyTo: "u-clean", threadId: "git-1", dispatch: { taskId: "t-clean" } });

    // 2) 底部裸发但主会话识别归属 <!-- thread:git-1 -->：剥离标记并挂回 git-1
    const rTagged = orgTurnReplies("u-tag", { outcome: "done", report: "好的，一并清理残留 worktree。\n<!-- thread:git-1 -->" }, [], [], NOW, [], undefined, all);
    expect(rTagged[0]).toMatchObject({ replyTo: "u-tag", threadId: "git-1", text: "好的，一并清理残留 worktree。" });

    // 3) 窗口截断保底：超过 limit 的老主动提醒根锚点被新续聊 threadId 引用时自动补回，不撕裂成无头新卡
    const { sliceWindowWithAnchors } = await import("./assistant.ts");
    const filler: AssistantMsg[] = [
      { id: "git-old", role: "assistant", text: "### 🧹 Git 清理提醒：老提醒", ts: "2026-12-01T15:00:00Z" },
      { id: "u-noise-1", role: "user", text: "无关 1", ts: "2026-12-02T01:00:00Z" },
      { id: "a-noise-1", role: "assistant", replyTo: "u-noise-1", text: "答 1", ts: "2026-12-02T01:01:00Z" },
      { id: "u-noise-2", role: "user", text: "无关 2", ts: "2026-12-03T01:00:00Z" },
      { id: "u-cont", role: "user", text: "继续查老提醒里的四个仓库", ts: "2026-12-13T10:00:00Z", threadId: "git-old" },
      { id: "a-cont", role: "assistant", replyTo: "u-cont", threadId: "git-old", text: "已派四个角色核查", ts: "2026-12-13T10:01:00Z" },
    ];
    expect(sliceWindowWithAnchors(filler, 3).map((m) => m.id)).toEqual(["git-old", "u-noise-2", "u-cont", "a-cont"]);
  });
});

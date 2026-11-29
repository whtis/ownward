// 流水线推进：段结束 → 下一段（换对模型、只带产物）→ 交付 → 待上线；读不出结果、发不出去都停下等人。交付走假的 git / gh
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { advancePipeline, checkRelease, contains, gateExec, initialPipeline, integrateTask, pushTask, shipTask, verifyShAtStart, type ExecResult, type PipelineIO, type ShipResult } from "./pipeline-runner.ts";
import { checkRollup, type CheckRollup } from "./github-pr.ts";
import { pipelineConfig, type AgentStage, type PipelineConf, type PipelineState } from "./pipeline.ts";
import type { CommandDeps, TurnMsg } from "./command-report.ts";
import type { WorkTask } from "./dispatch.ts";
import type { RunResult } from "./util.ts";

const conf = pipelineConfig({ enabled: true, roles: ["erp"] }), defaultConf = conf;
const T = (s: number) => new Date(Date.UTC(2026, 10, 3, 1, 0, s)).toISOString();
const block = (o: object) => `结论\n\`\`\`ownward-stage\n${JSON.stringify(o)}\n\`\`\``;

// 方案评审只在大改动时跑，老用例不用给它准备回复（真走到了会抛错，用例就会失败）
// Kernel 段：verify / 预发布命令走 exec（execs 记下跑了什么），CI 走 checks，推分支 / 合 integration 走 push / integrate（ships / merges 记次数）
type GateOpts = { integrate?: ShipResult; checks?: (n: number) => CheckRollup & { headSha?: string }; exec?: (command: string, n: number) => ExecResult; verifySh?: boolean };
function harness(replies: Record<Exclude<AgentStage, "planReview">, (n: number) => { text: string; verify?: TurnMsg["verify"][] }> & Partial<Record<"planReview", (n: number) => { text: string; verify?: TurnMsg["verify"][] }>>, opts: { failStart?: number; ship?: ShipResult; conf?: PipelineConf; codex?: (n: number) => string | Error } & GateOpts = {}) {
  const conf = opts.conf ?? defaultConf;
  const init = initialPipeline(conf, { roleId: "erp", bg: true, provider: "claude", worktree: true }, "t1")!;
  const task = { id: "t1", project: "erp-svc", task: "给客户列表加分页", title: "客户列表分页", cwd: "/w", branch: "ownward/t1", startHead: "abc", pipeline: init.state } as unknown as WorkTask;
  const execs: string[] = [], gates = { pushes: 0, merges: 0, checks: 0, legacy: 0 };
  const sent: { stage: AgentStage; model?: string; text: string; mutationId: string }[] = [], announced: string[] = [];
  const codexCalls: { model?: string; effort?: string; text: string }[] = [];
  const msgs = new Map<string, TurnMsg[]>();
  let clock = 0, failStart = opts.failStart ?? 0;
  const answer = (mutationId: string, stage: AgentStage) => {
    const n = (task.pipeline!.runs.filter((r) => r.stage === stage).length), reply = replies[stage]; if (!reply) throw new Error(`用例没给「${stage}」准备回复`); const r = reply(n);
    msgs.set(mutationId, [...(r.verify ?? []).map((v) => ({ role: "tool", name: "Bash", ts: T(5), verify: v })), { role: "assistant", text: r.text, ts: T(6) }]);
  };
  answer("dispatch:t1", "triage");
  const deps: CommandDeps = {
    tasks: () => [task], session: () => ({ id: "s1" }), queued: () => false,
    command: (_s, m) => (msgs.has(m) ? { commandId: m, createdAt: T(1) } : null),
    terminal: (c) => (msgs.has(c) ? { type: "completed", at: T(9) } : null),
    state: async () => ({ messages: [...msgs.values()].at(-1) ?? [] }),
  };
  const io: PipelineIO = {
    deps, now: () => Date.parse(T(0)) + (clock += 1000),
    save: (_t, p) => { task.pipeline = p; },
    async start(_t, stage, sc, text, mutationId) {
      if (failStart > 0) { failStart--; throw new Error("Runner 忙"); }
      sent.push({ stage, model: sc.model, text, mutationId }); answer(mutationId, stage);
    },
    async review(_t, sc, text) {
      codexCalls.push({ model: sc.model, effort: sc.effort, text });
      const r = opts.codex?.(codexCalls.length) ?? new Error("没配 codex");
      if (r instanceof Error) throw r;
      return r;
    },
    ship: async () => { gates.legacy++; return opts.ship ?? { ok: true, prUrl: "https://github.com/o/r/pull/7", base: "integration", integrated: true, note: "已推分支、开 PR 并合进 integration" }; },
    push: async () => { gates.pushes++; return opts.ship ?? { ok: true, prUrl: "https://github.com/o/r/pull/7", base: "integration", integrated: false, headSha: "h1", note: "已推分支并开 PR（目标 integration）" }; },
    integrate: async () => { gates.merges++; return opts.integrate ?? { ok: true, base: "integration", integrated: true, note: "已合进 integration" }; },
    checks: async () => { gates.checks++; return { headSha: "h1", ...(opts.checks?.(gates.checks) ?? { state: "pass", failed: [], pending: false }) }; },
    exec: async (_t, command) => { execs.push(command); return opts.exec?.(command, execs.length) ?? { code: 0, output: "ok" }; },
    killGroup: () => {},
    hasVerifySh: async () => opts.verifySh ?? false,
    announce: (_t, p) => { announced.push(p.status); },
  };
  // codex 评审在后台跑：没变化时让出一下事件循环再看一次，还没变化才算停住
  const step = () => advancePipeline(task, conf, io);
  const drive = async (max = 60) => { for (let i = 0; i < max; i++) if (!(await step()) && (await new Promise((r) => setTimeout(r, 0)), !(await step()))) break; };
  return { task, sent, codexCalls, announced, execs, gates, drive, p: () => task.pipeline as PipelineState };
}

describe("流水线推进", () => {
  test("走通：判断 → 方案 → 实现 → 自测 → 评审 → 交付 → 待上线，每段换对模型、只发一次", async () => {
    const h = harness({
      triage: () => ({ text: block({ route: "code", reason: "要改接口" }) }),
      plan: () => ({ text: block({ plan: "改 handler 和 service", verify: ["go test ./biz/..."] }) }),
      implement: () => ({ text: block({ summary: "加了分页" }) }),
      test: () => ({ text: block({ passed: true }), verify: [{ label: "go test", scope: "./biz/...", ok: true, trust: "exit" }] }),
      review: () => ({ text: block({ verdict: "pass", issues: [] }) }),
      fix: () => ({ text: block({ summary: "" }) }),
    });
    await h.drive();
    expect(h.sent.map((s) => `${s.stage}:${s.model}`)).toEqual(["plan:fable", "implement:opus", "test:sonnet", "review:opus"]);
    expect(new Set(h.sent.map((s) => s.mutationId)).size).toBe(4);
    expect(h.sent.find((s) => s.stage === "review")!.text).toContain("改 handler 和 service");   // 评审拿到方案
    expect(h.p()).toMatchObject({ status: "done", route: "code", prUrl: "https://github.com/o/r/pull/7", integrated: true });
    expect(h.p().runs.map((r) => r.stage)).toEqual(["triage", "plan", "implement", "test", "review", "verify", "ship", "ci", "stage", "release"]);
    expect(h.announced).toEqual(["done"]);
    // 项目没登记命令、仓库根也没有 verify.sh：verify / 预发布记跳过，不冒充跑过
    expect(h.p().runs.find((r) => r.stage === "verify")!.data).toEqual({ skipped: true, reason: "项目没有登记 verify 命令" });
    expect(h.p().runs.find((r) => r.stage === "stage")!.data).toEqual({ skipped: true, reason: "项目没有登记预发布命令" });
    expect(h.p().runs.find((r) => r.stage === "ci")!.data).toEqual({ state: "pass", url: "https://github.com/o/r/pull/7" });
    expect(h.gates).toMatchObject({ legacy: 0, pushes: 1, merges: 1, checks: 1 });
    expect(h.p().note).toBe("已到待上线：已推分支并开 PR（目标 integration）；已合进 integration；项目没有登记预发布命令");
    // 跳不跳过方案 / 评审在判断 / 自测收尾时按当时的规则记进记录（评审 HIGH-1）
    expect(h.p().runs[0].data.skipPlan).toBe(false);
    expect(h.p().runs.find((r) => r.stage === "test")!.data.skipReview).toBe(false);
  });
  test("大改动：方案评审（opus）要改 → 带上一版重写方案（fable）→ 直接实现；验收标准进 PR 描述", async () => {
    const h = harness({
      triage: () => ({ text: block({ route: "code", reason: "改表和接口" }) }),
      plan: (n) => ({ text: block({ plan: n === 1 ? "在 plan() 里过滤" : "放到统计层过滤", verify: ["go test ./..."], files: ["a", "b", "c", "d"], risk: "high", acceptance: [{ id: "AC-1", check: "完成率按检查点算" }] }) }),
      planReview: () => ({ text: block({ verdict: "revise", issues: [{ where: "plan.go", problem: "过滤后会被自动关闭判成已修复", fix: "放统计层" }] }) }),
      implement: () => ({ text: block({ summary: "加了忽略规则" }) }),
      test: () => ({ text: block({ passed: true }), verify: [{ label: "go test", scope: "./...", ok: true, trust: "exit" }] }),
      review: () => ({ text: block({ verdict: "pass", issues: [], acceptance: [{ id: "AC-1", status: "pass", evidence: "metrics_test.go" }] }) }),
      fix: () => ({ text: block({ summary: "" }) }),
    });
    await h.drive();
    expect(h.sent.map((s) => `${s.stage}:${s.model}`)).toEqual(["plan:fable", "planReview:opus", "plan:fable", "implement:opus", "test:sonnet", "review:opus"]);
    const rewrite = h.sent.filter((s) => s.stage === "plan")[1]!.text;
    expect(rewrite).toContain("上一版方案：\n在 plan() 里过滤");
    expect(rewrite).toContain("过滤后会被自动关闭判成已修复");
    expect(h.sent.find((s) => s.stage === "implement")!.text).toContain("放到统计层过滤");   // 实现拿到改过的那一版
    expect(h.p()).toMatchObject({ status: "done" });
  });
  test("要不要审方案在方案段收尾时记进记录：改过的那一版记 false；看门狗重跑改方案那一段时评审意见还在", async () => {
    const h = harness({
      triage: () => ({ text: block({ route: "code", reason: "改表" }) }),
      plan: (n) => ({ text: block({ plan: `第 ${n} 版`, verify: [], files: ["a"], risk: "high" }) }),
      planReview: () => ({ text: block({ verdict: "revise", issues: [{ where: "a.go", problem: "会误判已修复" }] }) }),
      implement: () => ({ text: block({ summary: "改了" }) }),
      test: () => ({ text: block({ passed: true }), verify: [{ label: "go test", scope: "./...", ok: true, trust: "exit" }] }),
      review: () => ({ text: block({ verdict: "pass", issues: [] }) }),
      fix: () => ({ text: block({ summary: "" }) }),
    });
    await h.drive();
    const plans = h.p().runs.filter((r) => r.stage === "plan");
    expect(plans.map((r) => r.data?.reviewPlan)).toEqual([true, false]);
    // 看门狗把「按意见改方案」那一段打断重跑：新记录的 note 仍以「方案评审」开头，指令里照样带上一版和意见
    const { promptContext, stagePrompt } = await import("./pipeline.ts");
    const note = `${plans[1]!.note}；上一次卡住了，看门狗让这一段重来`;
    const text = stagePrompt("plan", promptContext({ ...h.p(), runs: h.p().runs.slice(0, 3) }, h.task as any, note));
    expect(text).toContain("会误判已修复");
    expect(text).toContain("上一版方案");
  });
  test("不改代码的活（do）：fable（routes.do）办完就收尾，不推 PR，结论是实现段那一大段回答", async () => {
    const h = harness({
      triage: () => ({ text: block({ route: "do", reason: "要查库出清单" }) }),
      plan: () => ({ text: "" }), test: () => ({ text: "" }), review: () => ({ text: "" }), fix: () => ({ text: "" }),
      implement: () => ({ text: `结论：507 条旧问题要关单。\n${"依据……".repeat(400)}\n${block({ summary: "要关 507 条" })}` }),
    }, { ship: { ok: false, note: "不该走到交付" } as any });
    await h.drive();
    expect(h.sent.map((s) => `${s.stage}:${s.model}`)).toEqual(["implement:fable"]);
    expect(h.sent[0].text).toContain("不需要改仓库代码");
    expect(h.p()).toMatchObject({ status: "answered", route: "do" });
    expect(h.p().runs.map((r) => r.stage)).toEqual(["triage", "implement"]);
    expect(h.p().runs[1].model).toBe("fable");   // 记录里的模型和实际发出去的一致（不是 conf.stages 的 opus）
    expect(h.p().runs[1].summary!.length).toBeGreaterThan(1500);   // 最终结论不按 1500 字截
    expect(h.announced).toEqual([]);
  });
  test("自测没过：回修改，修完再测，过了才评审", async () => {
    const h = harness({
      triage: () => ({ text: block({ route: "simple" }) }), plan: () => ({ text: "" }),
      implement: () => ({ text: block({ summary: "改了" }) }),
      test: (n) => ({ text: block({ passed: n > 1 }), verify: [{ label: "go test", scope: "./a", ok: n > 1, trust: "exit" }] }),
      review: () => ({ text: block({ verdict: "pass" }) }),
      fix: () => ({ text: block({ summary: "修了空值" }) }),
    });
    await h.drive();
    expect(h.sent.map((s) => s.stage)).toEqual(["implement", "test", "fix", "test", "review"]);
    expect(h.sent.find((s) => s.stage === "fix")!.text).toContain("测试没过：./a");
    expect(h.p().status).toBe("done");
  });
  test("查询类：判断段直接回答，不开别的段、不交付、不打扰", async () => {
    const h = harness({ triage: () => ({ text: `一共 12 个接口。\n${block({ route: "answer" })}` }), plan: () => ({ text: "" }), implement: () => ({ text: "" }), test: () => ({ text: "" }), review: () => ({ text: "" }), fix: () => ({ text: "" }) });
    await h.drive();
    expect(h.sent).toEqual([]);
    expect(h.p()).toMatchObject({ status: "answered" });
    expect(h.p().runs[0].summary).toContain("一共 12 个接口");
    expect(h.announced).toEqual([]);
  });
  test("读不出结果块：停在这一段等人，并通知", async () => {
    const h = harness({ triage: () => ({ text: block({ route: "code" }) }), plan: () => ({ text: "我写好了方案（忘了结果块）" }), implement: () => ({ text: "" }), test: () => ({ text: "" }), review: () => ({ text: "" }), fix: () => ({ text: "" }) });
    await h.drive();
    expect(h.p()).toMatchObject({ status: "waiting", note: expect.stringContaining("方案") });
    expect(h.announced).toEqual(["waiting"]);
  });
  test("发不出去：重试到上限才停下", async () => {
    const h = harness({ triage: () => ({ text: block({ route: "simple" }) }), plan: () => ({ text: "" }), implement: () => ({ text: "" }), test: () => ({ text: "" }), review: () => ({ text: "" }), fix: () => ({ text: "" }) }, { failStart: 99 });
    await h.drive();
    expect(h.p()).toMatchObject({ status: "waiting", note: expect.stringContaining("发不出去") });
    expect(h.p().runs.at(-1)!.attempts).toBe(5);
  });
  test("交付失败：停下等人，不进待上线", async () => {
    const pass = { triage: () => ({ text: block({ route: "simple" }) }), plan: () => ({ text: "" }), implement: () => ({ text: block({ summary: "x" }) }), test: () => ({ text: block({ passed: true }), verify: [{ label: "go test", ok: true, trust: "exit" }] }), review: () => ({ text: block({ verdict: "pass" }) }), fix: () => ({ text: "" }) };
    const h = harness(pass, { ship: { ok: false, note: "推分支失败：rejected" } });
    await h.drive();
    expect(h.p()).toMatchObject({ status: "waiting", note: "推分支失败：rejected" });
    expect(h.p().runs.map((r) => r.stage)).not.toContain("release");
  });
});

describe("上线检测", () => {
  const conf2 = pipelineConfig({ releasedWhen: ["main", "release"] });
  const task = (p: Partial<PipelineState> = {}) => ({ id: "t1", task: "x", cwd: "/w", projectDir: "/repo", startHead: "base", startedAt: T(0), pipeline: { kind: "coding", status: "done", runs: [], headSha: "h1", ...p } }) as unknown as WorkTask;
  const git = (inBranches: string[], cherry: Record<string, string> = {}) => async (args: string[]) => {
    const a = args.join(" ");
    if (a.includes("merge-base --is-ancestor")) return { code: inBranches.some((b) => a.endsWith(`origin/${b}`)) ? 0 : 1, stdout: "", stderr: "" } as RunResult;
    if (a.includes(" cherry ")) { const b = a.match(/origin\/(\S+)/)![1]; return { code: 0, stdout: cherry[b] ?? "+ h1\n", stderr: "" } as RunResult; }
    return { code: 0, stdout: "", stderr: "" } as RunResult;
  };
  test("进了 main 还没进 release：记下进度，不算上线", async () => {
    const p = await checkRelease(task(), conf2, git(["main"]));
    expect(p).toMatchObject({ reached: ["main"] });
    expect(p?.released).toBeUndefined();
  });
  test("main 和 release 都进了：上线，任务锁住", async () => {
    expect(await checkRelease(task(), conf2, git(["main", "release"]))).toMatchObject({ released: true, releasedBy: "git", reached: ["main", "release"] });
  });
  test("squash / rebase 过的：补丁等价也认", async () => {
    expect(await contains(git([], { main: "- h1\n" }), "/repo", "h1", "base", "main")).toBe(true);
    expect(await contains(git([], { main: "+ h1\n- h0\n" }), "/repo", "h1", "base", "main")).toBe(false);
  });
  test("没交付过 / 已上线 / 没配上线规则：不查", async () => {
    expect(await checkRelease(task({ headSha: undefined }), conf2, git(["main", "release"]))).toBeNull();
    expect(await checkRelease(task({ released: true }), conf2, git(["main", "release"]))).toBeNull();
    expect(await checkRelease(task(), pipelineConfig({ releasedWhen: [] }), git(["main", "release"]))).toBeNull();
  });
});

describe("哪些任务走流水线", () => {
  test("配置里的角色、后台 Claude、有 worktree 才走；可以显式开关", () => {
    const base = { bg: true, provider: "claude", worktree: true };
    expect(initialPipeline(conf, { ...base, roleId: "erp" }, "x")?.model).toBe("sonnet");
    expect(initialPipeline(conf, { ...base, roleId: "other" }, "x")).toBeNull();
    expect(initialPipeline(conf, { ...base, roleId: "other", requested: "coding" }, "x")).not.toBeNull();
    expect(initialPipeline(conf, { ...base, roleId: "erp", requested: "none" }, "x")).toBeNull();
    expect(initialPipeline(conf, { ...base, roleId: "erp", provider: "codex" }, "x")).toBeNull();
    expect(initialPipeline(conf, { ...base, roleId: "erp", worktree: false }, "x")).toBeNull();
    expect(initialPipeline(pipelineConfig({ enabled: false, roles: ["erp"] }), { ...base, roleId: "erp" }, "x")).toBeNull();
  });
});

describe("交付", () => {
  const task = { id: "t1", task: "分页", cwd: "/w", branch: "ownward/t1", startHead: "abc" } as unknown as WorkTask;
  const p: PipelineState = { kind: "coding", status: "running", runs: [] };
  const ok = (stdout = ""): RunResult => ({ code: 0, stdout, stderr: "" } as RunResult);
  function fake(over: (args: string[]) => RunResult | undefined) {
    const calls: string[] = [];
    const run = async (args: string[]) => { const a = args.join(" ").replace("git -C /w ", "git "); calls.push(a); return over(args) ?? ok(); };
    return { calls, run };
  }
  const github = (integration: boolean, extra: (a: string) => RunResult | undefined = () => undefined) => fake((args) => {
    const a = args.join(" ");
    return extra(a) ?? (a.includes("rev-list --count") ? ok("2") : a.includes("ls-remote --heads origin integration") ? ok(integration ? "sha refs/heads/integration" : "") : a.includes("remote get-url") ? ok("git@github.com:o/r.git") : a.includes("symbolic-ref") ? ok("origin/main") : a.includes("gh pr create") ? ok("https://github.com/o/r/pull/7") : undefined);
  });
  test("有 integration：推分支、开 PR 到 integration、合进去", async () => {
    const f = github(true);
    const r = await shipTask(task, conf, p, f.run, ["main", "release/*"]);
    expect(r).toMatchObject({ ok: true, integrated: true, base: "integration", prUrl: "https://github.com/o/r/pull/7" });
    expect(f.calls).toContain("git push -u origin HEAD");
    expect(f.calls.some((c) => c.startsWith("gh pr create --base integration"))).toBe(true);
    expect(f.calls.some((c) => c.startsWith("gh pr merge https://github.com/o/r/pull/7 --merge"))).toBe(true);
  });
  test("重新入线后再交付：这个分支的 PR 已经合过，另开一个新的", async () => {
    // gh pr view 只回开着的 PR；合过的不算，所以这里回空 → 新开
    const f = github(true, (a) => (a.startsWith("gh pr view") ? ok("") : undefined));
    const r = await shipTask(task, conf, p, f.run, ["main"]);
    expect(f.calls.some((c) => c.startsWith("gh pr create"))).toBe(true);
    expect(r.integrated).toBe(true);
  });
  test("integration 关掉（空）或不自动合：只推分支开 PR", async () => {
    const f = github(true);
    expect(await shipTask(task, pipelineConfig({ integrationBranch: "" }), p, f.run, ["main"])).toMatchObject({ ok: true, integrated: false });
    expect(f.calls.some((c) => c.startsWith("gh pr merge"))).toBe(false);
    const g = github(true);
    expect(await shipTask(task, pipelineConfig({ autoMergeIntegration: false }), p, g.run, ["main"])).toMatchObject({ ok: true, integrated: false });
    expect(g.calls.some((c) => c.startsWith("gh pr merge"))).toBe(false);
  });
  test("没有 integration：PR 开到 main，但不合，停在待上线", async () => {
    const f = github(false);
    const r = await shipTask(task, conf, p, f.run, ["main", "release/*"]);
    expect(r).toMatchObject({ ok: true, integrated: false, base: "main" });
    expect(f.calls.some((c) => c.startsWith("gh pr merge"))).toBe(false);
  });
  test("没有提交：不推", async () => {
    const f = github(true, (a) => (a.includes("rev-list --count") ? ok("0") : undefined));
    expect(await shipTask(task, conf, p, f.run, ["main"])).toMatchObject({ ok: true, nothing: true });
    expect(f.calls.some((c) => c.includes("push"))).toBe(false);
  });
  test("任务分支受保护：不交付；integration 配成受保护：照样推分支开 PR，只是不合（评审 LOW-1）", async () => {
    expect((await shipTask({ ...task, branch: "main" } as WorkTask, conf, p, github(true).run, ["main"])).ok).toBe(false);
    const f = github(false);
    expect(await shipTask(task, pipelineConfig({ integrationBranch: "main" }), p, f.run, ["main"])).toMatchObject({ ok: true, integrated: false, prUrl: "https://github.com/o/r/pull/7" });
    expect(f.calls.some((c) => c.startsWith("gh pr merge"))).toBe(false);
  });
  test("推分支失败：如实报", async () => {
    const f = github(true, (a) => (a.includes("push -u") ? ({ code: 1, stdout: "", stderr: "rejected" } as RunResult) : undefined));
    expect(await shipTask(task, conf, p, f.run, ["main"])).toMatchObject({ ok: false, note: expect.stringContaining("rejected") });
  });
});

describe("交付前后的闸（verify / CI / 预发布，Kernel 自己跑）", () => {
  const flow = (review: (n: number) => { text: string } = () => ({ text: block({ verdict: "pass" }) })) => ({
    triage: () => ({ text: block({ route: "simple" }) }), plan: () => ({ text: "" }), implement: () => ({ text: block({ summary: "改了" }) }),
    test: () => ({ text: block({ passed: true }), verify: [{ label: "go test", ok: true, trust: "exit" }] }), review, fix: () => ({ text: block({ summary: "修了" }) }),
  });
  const gated = pipelineConfig({ enabled: true, roles: ["erp"], projects: { "erp-svc": { verify: "make verify B={branch}", stage: "make stage I={integration}" } } });
  test("登记了命令：在任务 worktree 跑，占位符换成引用过的分支名；过了才推分支，合进 integration 后跑预发布", async () => {
    const h = harness(flow(), { conf: gated });
    await h.drive();
    expect(h.execs).toEqual(["make verify B='ownward/t1'", "make stage I='integration'"]);
    expect(h.p().runs.find((r) => r.stage === "verify")!.data).toEqual({ passed: true, command: "make verify B='ownward/t1'", exitCode: 0, tail: "ok" });
    expect(h.p().runs.find((r) => r.stage === "stage")!.data).toMatchObject({ passed: true, command: "make stage I='integration'" });
    expect(h.p()).toMatchObject({ status: "done", integrated: true, prUrl: "https://github.com/o/r/pull/7", headSha: "h1" });
  });
  test("没登记 verify、仓库根有 verify.sh：认 bash verify.sh；预发布不猜", async () => {
    const h = harness(flow(), { verifySh: true });
    await h.drive();
    expect(h.execs).toEqual(["bash verify.sh"]);
    expect(h.p().status).toBe("done");
  });
  test("verify 没过：回修改（指令里带命令和输出尾巴），修完 自测 → 评审 → verify，过了再推分支", async () => {
    const h = harness(flow(), { conf: gated, exec: (c, n) => (n === 1 ? { code: 1, output: "line\n".repeat(80) + "FAIL a.test.ts" } : { code: 0, output: "ok" }) });
    await h.drive();
    expect(h.sent.map((s) => s.stage)).toEqual(["implement", "test", "review", "fix", "test", "review"]);
    const fix = h.sent.find((s) => s.stage === "fix")!.text;
    expect(fix).toContain("verify 没过");
    expect(fix).toContain("FAIL a.test.ts");
    const v = h.p().runs.find((r) => r.stage === "verify")!.data;
    expect(v.tail.split("\n")).toHaveLength(60);   // 输出只留尾 60 行
    expect(h.p().runs.find((r) => r.stage === "fix")!.note).toBe("verify：`make verify B='ownward/t1'` 退出码 1");
    expect(h.gates.pushes).toBe(1);
    expect(h.p().status).toBe("done");
  });
  test("CI 没过：回修改（带没过的检查名和 PR），修完再推同一个 PR、再等 CI；pending 时不推进", async () => {
    const pending: CheckRollup = { state: "pending", failed: [], pending: true };
    const reads: CheckRollup[] = [pending, pending, { state: "fail", failed: ["build"], pending: false }, { state: "pass", failed: [], pending: false }];
    const h = harness(flow(), { checks: (n) => reads[Math.min(n, reads.length) - 1]! });
    await h.drive();
    expect(h.p().runs.at(-1)!.stage).toBe("ci");   // 第一次查是 pending：停在 CI，等下一次 sweep
    expect(h.p().status).toBe("running");
    await h.drive();
    const fix = h.sent.find((s) => s.stage === "fix")!.text;
    expect(fix).toContain("PR 上的 CI 没过：没过的检查 build");
    expect(fix).toContain("https://github.com/o/r/pull/7");
    expect(h.gates).toMatchObject({ pushes: 2, checks: 4, merges: 1 });
    expect(h.p().status).toBe("done");
  });
  test("CI 60 分钟还是 pending：停下等人；重来接着等", async () => {
    const T0 = Date.parse(T(0));
    const task = { id: "t5", task: "x", cwd: "/w", branch: "b", startHead: "a", pipeline: { kind: "coding", status: "running", prUrl: "https://github.com/o/r/pull/9", runs: [{ stage: "verify", n: 1, startedAt: T(0), endedAt: T(0), outcome: "done", data: { skipped: true } }, { stage: "ci", n: 1, mutationId: "m", sent: true, startedAt: new Date(T0).toISOString() }] } } as unknown as WorkTask;
    let now = T0 + 59 * 60_000;
    const announced: string[] = [];
    const io = { now: () => now, save: (_t: any, p: any) => { task.pipeline = p; }, checks: async () => ({ state: "pending", failed: [], pending: true }), announce: (_t: any, p: any) => announced.push(p.status) } as unknown as PipelineIO;
    expect(await advancePipeline(task, conf, io)).toBe(false);
    now = T0 + 61 * 60_000;
    expect(await advancePipeline(task, conf, io)).toBe(true);
    expect(task.pipeline).toMatchObject({ status: "waiting", note: expect.stringContaining("CI 等了 60 分钟") });
    expect(task.pipeline!.runs.at(-1)).toMatchObject({ stage: "ci", outcome: "failed" });
    expect(announced).toEqual(["waiting"]);
  });
  test("预发布没过：已经合进 integration，停下等人，note 带输出尾巴；不回修", async () => {
    const h = harness(flow(), { conf: gated, exec: (c) => (c.startsWith("make stage") ? { code: 2, output: "deploying\nboom" } : { code: 0, output: "ok" }) });
    await h.drive();
    const note = h.p().note!;   // 先取：bun 的 toMatchObject 会把匹配器写回对象
    expect(h.p()).toMatchObject({ status: "waiting", integrated: true });
    expect(note).toStartWith("预发布没过（`make stage I='integration'` 退出码 2）");
    expect(note).toContain("boom");
    expect(h.sent.map((s) => s.stage)).not.toContain("fix");
    expect(h.announced).toEqual(["waiting"]);
  });
  test("不自动合 / 目标受保护（integrate 不合）：照样等 CI，停在待上线，预发布记跳过、不跑", async () => {
    const h = harness(flow(), { conf: gated, integrate: { ok: true, base: "main", integrated: false, note: "PR 目标是 main，合进去要你点" } });
    await h.drive();
    expect(h.execs).toEqual(["make verify B='ownward/t1'"]);
    expect(h.gates.checks).toBe(1);
    expect(h.p().runs.find((r) => r.stage === "stage")!.data).toEqual({ skipped: true, reason: "没合进 integration，不跑预发布" });
    expect(h.p()).toMatchObject({ status: "done", integrated: false });
  });
  test("没有 PR（远端不是 GitHub）：CI 记 none，不查 gh", async () => {
    const h = harness(flow(), { ship: { ok: true, integrated: false, note: "已推分支 ownward/t1" } });
    await h.drive();
    expect(h.gates.checks).toBe(0);
    expect(h.p().runs.find((r) => r.stage === "ci")!.data).toEqual({ state: "none" });
    expect(h.p().status).toBe("done");
  });
  test("老数据：没有 verify 记录就已经到了交付（在跑的老流水线）：按老路线一口气推 / PR / 合，直接待上线", async () => {
    const task = { id: "t6", task: "x", cwd: "/w", branch: "b", startHead: "a", pipeline: { kind: "coding", status: "running", runs: [{ stage: "review", n: 1, startedAt: T(0), endedAt: T(0), outcome: "done", data: { verdict: "pass" } }, { stage: "ship", n: 1, startedAt: T(1) }] } } as unknown as WorkTask;
    let legacy = 0, pushes = 0;
    const io = { now: () => Date.parse(T(10)), save: (_t: any, p: any) => { task.pipeline = p; }, announce: () => {}, ship: async () => { legacy++; return { ok: true, prUrl: "u", base: "integration", integrated: true, note: "已推分支、开 PR 并合进 integration" }; }, push: async () => { pushes++; return { ok: true, note: "" }; } } as unknown as PipelineIO;
    expect(await advancePipeline(task, conf, io)).toBe(true);
    expect([legacy, pushes]).toEqual([1, 0]);
    expect(task.pipeline!.runs.map((r) => r.stage)).toEqual(["review", "ship", "release"]);
    expect(task.pipeline).toMatchObject({ status: "done", integrated: true });
  });
  test("追加之后重新入线：上一轮合进去过，这一轮推完分支要重新合", async () => {
    const h = harness(flow(), { conf: gated });
    await h.drive();
    expect(h.gates.merges).toBe(1);
    const { reopenForFollowUp } = await import("./pipeline.ts");
    reopenForFollowUp(h.p(), "再加个排序", gated, T(30));
    await h.drive();
    expect(h.gates.merges).toBe(2);
    expect(h.p()).toMatchObject({ status: "done", integrated: true });
  });
});

describe("评审返修：CI 读数、合不成、进程组、预发布互斥、verify.sh 来源、分支名", () => {
  const T0 = Date.parse(T(0)), url = "https://github.com/o/r/pull/9";
  const gateTask = (id: string, runs: any[], extra: Record<string, unknown> = {}) => ({ id, project: "svc", task: "x", cwd: "/w", branch: "ownward/x", startHead: "a", pipeline: { kind: "coding", status: "running", runs: [{ stage: "verify", n: 1, startedAt: T(0), endedAt: T(0), outcome: "done", data: { skipped: true } }, ...runs], ...extra } }) as unknown as WorkTask;
  const ioOf = (task: WorkTask, over: Record<string, unknown>, clock: { now: number }) => ({ now: () => clock.now, save: (_t: any, p: any) => { task.pipeline = p; }, announce: () => {}, killGroup: () => {}, hasVerifySh: async () => false, ...over }) as unknown as PipelineIO;
  test("CI：刚推完一个检查都没有当还在跑（宽限 5 分钟）；PR head 不是这次推的提交当还在跑；之后 pending → pass", async () => {
    const task = gateTask("c1", [{ stage: "ci", n: 1, mutationId: "m", sent: true, startedAt: new Date(T0).toISOString() }], { prUrl: url, headSha: "new" });
    const reads: (CheckRollup & { headSha?: string })[] = [
      { state: "none", failed: [], pending: false, headSha: "new" },
      { state: "fail", failed: ["build"], pending: false, headSha: "old" },
      { state: "pending", failed: [], pending: true, headSha: "new" },
      { state: "pass", failed: [], pending: false, headSha: "new" },
    ];
    const clock = { now: T0 + 10_000 };
    let n = 0;
    const io = ioOf(task, { checks: async () => reads[n++]! }, clock);
    for (let i = 0; i < 3; i++) { expect(await advancePipeline(task, conf, io)).toBe(false); clock.now += 30_000; }
    expect(await advancePipeline(task, conf, io)).toBe(true);
    expect(task.pipeline!.runs.find((r) => r.stage === "ci")!.data).toEqual({ state: "pass", url });
  });
  test("CI：宽限过了还是一个检查都没有，才认「没配 CI」", async () => {
    const task = gateTask("c2", [{ stage: "ci", n: 1, mutationId: "m", sent: true, startedAt: new Date(T0).toISOString() }], { prUrl: url, headSha: "h" });
    const clock = { now: T0 + 4 * 60_000 };
    const io = ioOf(task, { checks: async () => ({ state: "none", failed: [], pending: false, headSha: "h" }) }, clock);
    expect(await advancePipeline(task, conf, io)).toBe(false);
    clock.now = T0 + 6 * 60_000;
    expect(await advancePipeline(task, conf, io)).toBe(true);
    expect(task.pipeline!.runs.find((r) => r.stage === "ci")!.data).toEqual({ state: "none", url });
  });
  test("合 integration 试了没合成（合并失败 / 出错）：停下等人，不当「不适用」放过去；设定上不合才记跳过", async () => {
    for (const integrate of [async () => ({ ok: true, integrated: false, failed: true, note: "合 integration 没成功：conflict" }), async () => { throw new Error("gh 挂了"); }]) {
      const task = gateTask("s1", [{ stage: "stage", n: 1, startedAt: T(1) }], { prUrl: url });
      const execs: string[] = [];
      const io = ioOf(task, { integrate, exec: async (_t: any, c: string) => { execs.push(c); return { code: 0, output: "" }; } }, { now: T0 });
      expect(await advancePipeline(task, pipelineConfig({ projects: { svc: { stage: "make stage" } } }), io)).toBe(true);
      expect(task.pipeline).toMatchObject({ status: "waiting", integrated: false });
      expect(task.pipeline!.runs.at(-1)).toMatchObject({ stage: "stage", outcome: "failed" });
      expect(execs).toEqual([]);
    }
  });
  test("daemon 重启：记录里有进程组、内存里没有这个命令 → 先杀掉整组再重跑，新的进程组记进记录", async () => {
    const task = gateTask("v1", [], {});
    task.pipeline!.runs = [{ stage: "verify", n: 1, mutationId: "pipeline:v1:0", sent: true, startedAt: new Date(T0).toISOString(), pgid: 4242 } as any];
    const killed: number[] = [];
    let release!: (r: ExecResult) => void;
    const io = ioOf(task, { killGroup: (g: number) => killed.push(g), hasVerifySh: async () => true, exec: (_t: any, _c: string, _ms: number, onSpawn?: (g: number) => void) => { onSpawn?.(5151); return new Promise<ExecResult>((r) => { release = r; }); } }, { now: T0 + 60_000 });
    expect(await advancePipeline(task, conf, io)).toBe(true);
    expect(killed).toEqual([4242]);
    expect(task.pipeline!.runs[0].pgid).toBe(5151);
    release({ code: 0, output: "ok" }); await new Promise((r) => setTimeout(r, 0));
    expect(await advancePipeline(task, conf, io)).toBe(true);
    expect(task.pipeline!.runs[0]).toMatchObject({ outcome: "done", data: { passed: true, command: "bash verify.sh" } });
    expect(task.pipeline!.runs[0].pgid).toBeUndefined();
  });
  test("同一个项目同一时间只跑一个预发布命令：另一个等下一轮", async () => {
    const c = pipelineConfig({ projects: { svc: { stage: "make stage" } } });
    let release!: (r: ExecResult) => void;
    const execs: string[] = [];
    const exec = (_t: any, cmd: string) => { execs.push(cmd); return execs.length === 1 ? new Promise<ExecResult>((r) => { release = r; }) : Promise.resolve({ code: 0, output: "" }); };
    const a = gateTask("l1", [{ stage: "stage", n: 1, startedAt: T(1) }], { prUrl: url, integrated: true });
    const b = gateTask("l2", [{ stage: "stage", n: 1, startedAt: T(1) }], { prUrl: url, integrated: true });
    const ioA = ioOf(a, { exec }, { now: T0 }), ioB = ioOf(b, { exec }, { now: T0 });
    expect(await advancePipeline(a, c, ioA)).toBe(true);
    expect(await advancePipeline(b, c, ioB)).toBe(false);
    expect(execs).toHaveLength(1);
    release({ code: 0, output: "" }); await new Promise((r) => setTimeout(r, 0));
    expect(await advancePipeline(b, c, ioB)).toBe(true);
    expect(execs).toHaveLength(2);
  });
  test("分支名带空白 / $ 这类、命令里又用了 {branch}：不跑，停下等人写原因", async () => {
    const task = gateTask("b1", [{ stage: "verify", n: 1, startedAt: T(1) }]);
    (task as any).branch = "feat x";
    task.pipeline!.runs = [task.pipeline!.runs[1]!];
    const execs: string[] = [];
    const io = ioOf(task, { exec: async (_t: any, cmd: string) => { execs.push(cmd); return { code: 0, output: "" }; } }, { now: T0 });
    expect(await advancePipeline(task, pipelineConfig({ projects: { svc: { verify: "make verify B={branch}" } } }), io)).toBe(true);
    expect(task.pipeline).toMatchObject({ status: "waiting" });
    expect(task.pipeline!.note).toContain("{branch}");
    expect(execs).toEqual([]);
  });
  test("verify.sh 只认任务起点就有的：git cat-file -e <startHead>:verify.sh；没有起点不认", async () => {
    const calls: string[] = [];
    const run = async (args: string[]) => { calls.push(args.join(" ")); return { code: 0, stdout: "", stderr: "" } as RunResult; };
    expect(await verifyShAtStart({ cwd: "/w", startHead: "abc" }, run)).toBe(true);
    expect(calls).toEqual(["git -C /w cat-file -e abc:verify.sh"]);
    expect(await verifyShAtStart({ cwd: "/w" }, run)).toBe(false);
    expect(calls).toHaveLength(1);
  });
  test("闸命令在独立进程组里跑：超时整组杀掉（不留孤儿）；OWNWARD_* 根不带进去", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ownward-gate-exec-")), pidFile = join(dir, "pid");
    const prev = process.env.OWNWARD_DATA_ROOT;
    process.env.OWNWARD_DATA_ROOT = "/should/not/leak";
    try {
      const env = await gateExec({ cwd: dir }, "echo ${OWNWARD_DATA_ROOT:-unset}", 10_000);
      expect(env).toEqual({ code: 0, output: "unset\n" });
      let pg = 0;
      const r = await gateExec({ cwd: dir }, `sleep 30 & echo $! > ${pidFile}; wait`, 300, (g) => { pg = g; });
      expect(r.code).toBe(124);
      expect(pg).toBeGreaterThan(0);
      const child = Number(readFileSync(pidFile, "utf8").trim());
      await new Promise((res) => setTimeout(res, 100));
      expect(() => process.kill(child, 0)).toThrow();   // 子进程也没了
    } finally {
      if (prev === undefined) delete process.env.OWNWARD_DATA_ROOT; else process.env.OWNWARD_DATA_ROOT = prev;
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);
  test("主进程退出后宽限一会儿就返回：起了握着输出管道的后台服务也不当超时、不把整组杀掉（复核 LOW-B）", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ownward-gate-bg-")), pidFile = join(dir, "pid");
    let pg = 0;
    try {
      const started = Date.now();
      const r = await gateExec({ cwd: dir }, `sleep 20 & echo $! > ${pidFile}; echo deployed`, 10_000, (g) => { pg = g; }, 200);
      expect(r).toEqual({ code: 0, output: "deployed\n" });
      expect(Date.now() - started).toBeLessThan(3_000);
      expect(() => process.kill(Number(readFileSync(pidFile, "utf8").trim()), 0)).not.toThrow();   // 后台服务还活着
    } finally {
      try { process.kill(-pg, "SIGKILL"); } catch { /* 已经没了 */ }
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);
  test("推分支成功但没拿到提交号：清掉上一轮的 headSha，CI 不拿旧值去比（复核 LOW-C）", async () => {
    const task = gateTask("h1", [{ stage: "ship", n: 1, startedAt: T(1) }], { headSha: "old", prUrl: url });
    const io = ioOf(task, { push: async () => ({ ok: true, prUrl: url, base: "integration", integrated: false, note: "已推分支并开 PR" }) }, { now: T0 });
    expect(await advancePipeline(task, conf, io)).toBe(true);
    expect(task.pipeline!.headSha).toBeUndefined();
    expect(task.pipeline!.runs.find((r) => r.stage === "ship")).toMatchObject({ outcome: "done", data: { prUrl: url } });
  });
  test("合之前 PR 已经是 MERGED：当合进去了，不再合（评审 LOW-2）", async () => {
    const calls: string[] = [];
    const run = async (args: string[]) => { const a = args.join(" "); calls.push(a); return { code: 0, stdout: a.includes("--json state") ? "MERGED\n" : "", stderr: "" } as RunResult; };
    const t = { id: "t1", cwd: "/w", branch: "ownward/t1" } as unknown as WorkTask;
    expect(await integrateTask(t, conf, { kind: "coding", status: "running", runs: [], prUrl: url, base: "integration" }, run, ["main"])).toMatchObject({ integrated: true });
    expect(calls.some((c) => c.startsWith("gh pr merge"))).toBe(false);
  });
  test("checkRollup：同一个检查重跑过只看最近一次（#53：放行后重跑通过，旧的失败不再算）", () => {
    const v = "PR Branch Validation", u = "Required Unit Tests";
    const rollup = [
      { name: "Validate", workflowName: v, conclusion: "FAILURE", startedAt: "2026-11-10T03:58:27Z" },
      { name: "Validate", workflowName: v, conclusion: "FAILURE", startedAt: "2026-11-10T06:35:22Z" },
      { name: "Validate", workflowName: v, conclusion: "SUCCESS", startedAt: "2026-11-10T06:36:25Z" },
      { name: "backend", workflowName: u, conclusion: "SUCCESS", startedAt: "2026-11-10T03:58:27Z" },
    ];
    expect(checkRollup(rollup)).toEqual({ state: "pass", failed: [], pending: false });
    // 反过来：先过后挂，最近一次挂了就是没过；最近一次还在跑就是 pending
    expect(checkRollup([rollup[2], { ...rollup[0], startedAt: "2026-11-10T07:00:00Z" }])).toMatchObject({ state: "fail", failed: ["Validate"] });
    expect(checkRollup([rollup[0], { name: "Validate", workflowName: v, status: "IN_PROGRESS", conclusion: "", startedAt: "2026-11-10T07:00:00Z" }])).toMatchObject({ state: "pending", failed: [] });
    // 同名但不同工作流是两个检查；没名字的各算各的
    expect(checkRollup([{ name: "test", workflowName: "a", conclusion: "FAILURE" }, { name: "test", workflowName: "b", conclusion: "SUCCESS" }])).toMatchObject({ state: "fail" });
    expect(checkRollup([{ conclusion: "FAILURE" }, { conclusion: "SUCCESS" }])).toMatchObject({ state: "fail" });
  });
  test("checkRollup：STARTUP_FAILURE / ACTION_REQUIRED 也算没过（评审 LOW-3）", () => {
    expect(checkRollup([{ name: "a", conclusion: "STARTUP_FAILURE" }, { name: "b", conclusion: "ACTION_REQUIRED" }, { name: "c", conclusion: "SUCCESS" }])).toEqual({ state: "fail", failed: ["a", "b"], pending: false });
    expect(checkRollup([{ name: "c", status: "IN_PROGRESS", conclusion: "" }])).toMatchObject({ state: "pending" });
    expect(checkRollup([])).toMatchObject({ state: "none" });
  });
});

describe("答完的任务接着会话问之后，点「按流水线改」重新入线（和 a87db97 对话模式的交叉）", () => {
  test("重新入线从判断走新路线：清掉对话模式、这一轮的 skipPlan / skipReview 照记、照样过三道闸", async () => {
    const h = harness({
      triage: (n) => ({ text: block({ route: n === 1 ? "answer" : "simple" }) }), plan: () => ({ text: "" }), implement: () => ({ text: block({ summary: "改了" }) }),
      test: () => ({ text: block({ passed: true }), verify: [{ label: "go test", ok: true, trust: "exit" }] }), review: () => ({ text: block({ verdict: "pass" }) }), fix: () => ({ text: "" }),
    }, { conf: pipelineConfig({ enabled: true, roles: ["erp"], skip: ["review"] }) });
    await h.drive();
    expect(h.p().status).toBe("answered");
    h.p().chatSince = T(20);   // 人在任务页接着问过（enterPipelineChat）
    const { reopenForFollowUp } = await import("./pipeline.ts");
    expect(reopenForFollowUp(h.p(), "那就改成分页", pipelineConfig({}), T(30))).toEqual({ kind: "reopened", stage: "triage" });
    await h.drive();
    expect(h.p()).toMatchObject({ status: "done", integrated: true });
    expect(h.p().chatSince).toBeUndefined();
    const lap = h.p().runs.slice(1);
    expect(lap.map((r) => r.stage)).toEqual(["triage", "implement", "test", "verify", "ship", "ci", "stage", "release"]);
    expect(lap[0]).toMatchObject({ followUp: "那就改成分页", data: { route: "simple", skipPlan: false } });
    expect(lap[2]!.data.skipReview).toBe(true);
    expect(h.gates.legacy).toBe(0);
  });
});

describe("推分支开 PR / 合 integration 拆成两步", () => {
  const task = { id: "t1", task: "分页", cwd: "/w", branch: "ownward/t1", startHead: "abc" } as unknown as WorkTask;
  const ok = (stdout = ""): RunResult => ({ code: 0, stdout, stderr: "" } as RunResult);
  const fake = () => {
    const calls: string[] = [];
    const run = async (args: string[]) => { const a = args.join(" ").replace("git -C /w ", "git "); calls.push(a);
      return a.includes("rev-list --count") ? ok("2") : a.includes("ls-remote --heads origin integration") ? ok("sha refs/heads/integration") : a.includes("remote get-url") ? ok("git@github.com:o/r.git") : a.includes("gh pr create") ? ok("https://github.com/o/r/pull/7") : ok(); };
    return { calls, run };
  };
  test("pushTask 只推分支开 PR，不合；integrateTask 再合", async () => {
    const f = fake();
    const r = await pushTask(task, conf, { kind: "coding", status: "running", runs: [] }, f.run, ["main"]);
    expect(r).toMatchObject({ ok: true, integrated: false, base: "integration", prUrl: "https://github.com/o/r/pull/7" });
    expect(f.calls.some((c) => c.startsWith("gh pr merge"))).toBe(false);
    const m = await integrateTask(task, conf, { kind: "coding", status: "running", runs: [], prUrl: r.prUrl, base: r.base }, f.run, ["main"]);
    expect(m).toMatchObject({ integrated: true, base: "integration" });
    expect(f.calls.some((c) => c.startsWith("gh pr merge https://github.com/o/r/pull/7 --merge"))).toBe(true);
  });
  test("integrateTask：不自动合 / PR 目标不是 integration：不合", async () => {
    const f = fake();
    expect(await integrateTask(task, pipelineConfig({ autoMergeIntegration: false }), { kind: "coding", status: "running", runs: [], prUrl: "u", base: "integration" }, f.run, ["main"])).toMatchObject({ integrated: false });
    expect(await integrateTask(task, conf, { kind: "coding", status: "running", runs: [], prUrl: "u", base: "main" }, f.run, ["main"])).toMatchObject({ integrated: false });
    expect(f.calls.some((c) => c.startsWith("gh pr merge"))).toBe(false);
  });
});

describe("看门狗打断的那一段", () => {
  test("重跑一次；同一段第二次还卡就停下等人", async () => {
    const conf2 = pipelineConfig({ enabled: true, roles: ["erp"] });
    const task = { id: "t1", task: "x", cwd: "/w", branch: "b", startHead: "a", pipeline: { kind: "coding", status: "running", runs: [{ stage: "implement", n: 1, mutationId: "m1", sent: true, startedAt: T(0), watchdogRetry: true }] } } as unknown as WorkTask;
    const deps: CommandDeps = { tasks: () => [task], session: () => ({ id: "s" }), queued: () => false, command: (_s, m) => ({ commandId: m, createdAt: T(1) }), terminal: () => ({ type: "interrupted", at: T(9) }), state: async () => ({ messages: [] }) };
    const io = { deps, now: () => Date.parse(T(10)), save: (_t: any, p: any) => { task.pipeline = p; }, start: async () => {}, ship: async () => ({ ok: true, note: "" }), announce: () => {} } as unknown as PipelineIO;
    await advancePipeline(task, conf2, io);
    expect(task.pipeline!.status).toBe("running");
    expect(task.pipeline!.runs.map((r) => r.stage)).toEqual(["implement", "implement"]);
    task.pipeline!.runs[1] = { ...task.pipeline!.runs[1], mutationId: "m2", sent: true, watchdogRetry: true };
    await advancePipeline(task, conf2, io);
    expect(task.pipeline).toMatchObject({ status: "waiting", note: expect.stringContaining("两次都卡住了") });
  });
});

describe("哪些任务走流水线", () => {
  test("roles 写 * = 所有角色；codex / 不开 worktree / 前台的不走", () => {
    const all = pipelineConfig({ enabled: true, roles: ["*"] });
    expect(initialPipeline(all, { roleId: "biz-ops", bg: true, provider: "claude", worktree: true }, "t1")).not.toBeNull();
    expect(initialPipeline(all, { roleId: "biz-ops", bg: true, provider: "codex", worktree: true }, "t1")).toBeNull();
    expect(initialPipeline(all, { roleId: "biz-ops", bg: true, provider: "claude", worktree: false }, "t1")).toBeNull();
    expect(initialPipeline(pipelineConfig({ enabled: true, roles: ["erp"] }), { roleId: "biz-ops", bg: true, provider: "claude", worktree: true }, "t1")).toBeNull();
  });
});

describe("评审交给 codex（stages.review.provider）", () => {
  const codexConf = pipelineConfig({ enabled: true, roles: ["erp"], stages: { review: { provider: "codex", model: "gpt-5.5", effort: "high" } } });
  const flow = { triage: () => ({ text: block({ route: "simple" }) }), plan: () => ({ text: "" }), implement: () => ({ text: block({ summary: "加了分页" }) }),
    test: () => ({ text: block({ passed: true }), verify: [{ label: "go test", ok: true, trust: "exit" }] }), review: () => ({ text: block({ verdict: "pass" }) }), fix: () => ({ text: block({ summary: "修了" }) }) };
  test("配置：只有评审段认 provider；codex 没写模型就跟随 codex 默认，不落到 opus", () => {
    const c = pipelineConfig({ stages: { review: { provider: "codex" }, implement: { provider: "codex" } } });
    expect(c.stages.review).toEqual({ provider: "codex" });
    expect(c.stages.implement).toEqual({ model: "opus" });
    expect(pipelineConfig({ stages: { review: { provider: "claude" } } }).stages.review).toEqual({ model: "opus" });
  });
  test("codex 审过：不往任务会话发评审，按它的结论交付；节点上标 codex", async () => {
    const h = harness(flow, { conf: codexConf, codex: () => `看过了，没问题。\n${block({ verdict: "pass", issues: [] })}` });
    await h.drive();
    expect(h.sent.map((s) => s.stage)).toEqual(["implement", "test"]);
    expect(h.codexCalls).toHaveLength(1);
    expect(h.codexCalls[0]).toMatchObject({ model: "gpt-5.5", effort: "high" });
    expect(h.codexCalls[0].text).toContain("你是评审");
    const review = h.p().runs.find((r) => r.stage === "review")!;
    expect(review).toMatchObject({ provider: "codex", model: "codex · gpt-5.5", outcome: "done", summary: expect.stringContaining("看过了，没问题。") });
    expect(h.p().status).toBe("done");
  });
  test("codex 要改：回修改（Claude 会话），修完再交给 codex 审", async () => {
    const h = harness(flow, { conf: codexConf, codex: (n) => block(n === 1 ? { verdict: "changes", issues: [{ file: "a.go", problem: "没处理空页", fix: "判空" }] } : { verdict: "pass" }) });
    await h.drive();
    expect(h.sent.map((s) => s.stage)).toEqual(["implement", "test", "fix", "test"]);
    expect(h.sent.find((s) => s.stage === "fix")!.text).toContain("没处理空页");
    expect(h.codexCalls).toHaveLength(2);
    expect(h.p().status).toBe("done");
  });
  test("codex 审不了（报错 / 没有结果块）：这一轮换 Claude 审（用 opus，不用 codex 的模型），不多占评审轮数", async () => {
    for (const fail of [new Error("额度用完"), "我看了一下，大体可以", '请求体是 {"host": "localhost", "port": 8080}，没看出问题']) {
      const h = harness(flow, { conf: codexConf, codex: () => fail });
      await h.drive();
      expect(h.sent.map((s) => `${s.stage}:${s.model}`)).toEqual(["implement:opus", "test:sonnet", "review:opus"]);
      const reviews = h.p().runs.filter((r) => r.stage === "review");
      expect(reviews).toHaveLength(1);
      expect(reviews[0]).toMatchObject({ provider: "claude", model: "opus", note: expect.stringContaining("Codex 审不了") });
      expect(h.p().status).toBe("done");
    }
  });
  test("已经发给 Claude 的评审，中途改成 codex 也不换人", async () => {
    const task = { id: "t9", task: "x", cwd: "/w", branch: "b", startHead: "a", pipeline: { kind: "coding", status: "running", runs: [{ stage: "review", n: 1, mutationId: "m1", sent: true, startedAt: T(0) }] } } as unknown as WorkTask;
    const deps: CommandDeps = { tasks: () => [task], session: () => ({ id: "s" }), queued: () => false, command: () => null, terminal: () => null, state: async () => ({ messages: [] }) };
    let called = 0;
    const io = { deps, now: () => Date.parse(T(10)), save: (_t: any, p: any) => { task.pipeline = p; }, start: async () => {}, review: async () => { called++; return ""; }, ship: async () => ({ ok: true, note: "" }), announce: () => {} } as unknown as PipelineIO;
    expect(await advancePipeline(task, codexConf, io)).toBe(false);
    expect(called).toBe(0);
    expect(task.pipeline!.runs[0].provider).toBeUndefined();
  });
  test("daemon 重启丢了在审的 codex 进程：重新起一次", async () => {
    const task = { id: "t8", task: "x", cwd: "/w", branch: "b", startHead: "a", pipeline: { kind: "coding", status: "running", runs: [{ stage: "review", n: 1, provider: "codex", mutationId: "pipeline:t8:1", sent: true, startedAt: T(0) }] } } as unknown as WorkTask;
    let called = 0;
    const io = { deps: {} as CommandDeps, now: () => Date.parse(T(10)), save: (_t: any, p: any) => { task.pipeline = p; }, start: async () => {}, review: async () => { called++; return block({ verdict: "pass" }); }, ship: async () => ({ ok: true, note: "" }), announce: () => {} } as unknown as PipelineIO;
    expect(await advancePipeline(task, codexConf, io)).toBe(true);
    expect(called).toBe(1);
    await new Promise((r) => setTimeout(r, 0));
    expect(await advancePipeline(task, codexConf, io)).toBe(true);
    expect(task.pipeline!.runs.map((r) => r.stage)).toEqual(["review", "verify"]);
  });
});

import { stageConfOf } from "./pipeline-runner.ts";
import { pipelineConfig as pcfg } from "./pipeline.ts";
describe("路线级模型 / 深度（stageConfOf）", () => {
  const conf = pcfg({ enabled: true });
  const run = (stage: string) => ({ stage }) as any;
  test("do（调研思考）的实现用 fable + high；simple 用 opus + low；code 的实现仍按阶段（opus）", () => {
    expect(stageConfOf(run("implement"), conf, { route: "do" } as any)).toMatchObject({ model: "fable", effort: "high" });
    expect(stageConfOf(run("implement"), conf, { route: "simple" } as any)).toMatchObject({ model: "opus", effort: "low" });
    expect(stageConfOf(run("implement"), conf, { route: "code" } as any).model).toBe("opus");
  });
  test("code 路线的思考深度随判断给的复杂度；段自己写了 effort 以段为准；其它路线 / 段不受影响", () => {
    expect(stageConfOf(run("plan"), conf, { route: "code", complexity: "high" } as any)).toMatchObject({ model: "fable", effort: "high" });
    expect(stageConfOf(run("implement"), conf, { route: "code", complexity: "low" } as any).effort).toBe("low");
    expect(stageConfOf(run("test"), conf, { route: "code", complexity: "high" } as any).effort).toBeUndefined();
    expect(stageConfOf(run("implement"), conf, { route: "code" } as any).effort).toBeUndefined();
    const own = pcfg({ enabled: true, stages: { implement: { effort: "max" } } });
    expect(stageConfOf(run("implement"), own, { route: "code", complexity: "low" } as any).effort).toBe("max");
  });
  test("routes 可在 config 里改", () => {
    const c = pcfg({ enabled: true, routes: { do: { model: "opus", effort: "medium" } } });
    expect(stageConfOf(run("implement"), c, { route: "do" } as any)).toMatchObject({ model: "opus", effort: "medium" });
  });
});

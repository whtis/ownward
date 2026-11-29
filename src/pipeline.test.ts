// 编码流水线的纯逻辑：结果块怎么读、下一步去哪、轮数上限、节点视图。推进（发消息 / 交付）在 pipeline-runner.test.ts
import { describe, expect, test } from "bun:test";
import { CONTRADICT_NOTE, PLAN_REVISE_NOTE, acceptanceOf, gateCommand, needsPlanReview, acceptanceResultsOf, nextStep, parseStageResult, reviewBlockers, settledOf, pipelineConfig, pipelineNodes, promptContext, chatsInSession, releaseProgress, reopenForFollowUp, stagePrompt, testVerdict, type PipelineState, type StageRun } from "./pipeline.ts";

const conf = pipelineConfig({ enabled: true, roles: ["erp"] });
const run = (stage: StageRun["stage"], data: any, outcome: StageRun["outcome"] = "done", extra: Partial<StageRun> = {}): StageRun => ({ stage, n: 1, startedAt: "t", endedAt: "t", outcome, data, summary: "s", ...extra });
const state = (...runs: StageRun[]): PipelineState => ({ kind: "coding", status: "running", runs });

describe("配置", () => {
  test("缺省：评审 opus、方案 fable、实现 opus；可以只改评审", () => {
    expect(pipelineConfig(undefined)).toMatchObject({ enabled: false, integrationBranch: "integration", stages: { review: { model: "opus" }, plan: { model: "fable" }, implement: { model: "opus" }, triage: { model: "sonnet" } } });
    expect(pipelineConfig({ stages: { review: { model: "codex-x", effort: "high" } } }).stages.review).toEqual({ model: "codex-x", effort: "high" });
  });
});

describe("结果块", () => {
  test("读最后一个 ownward-stage 块；没有、坏的都是 null", () => {
    expect(parseStageResult("说明\n```ownward-stage\n{\"route\":\"a\"}\n```\n再说\n```ownward-stage\n{\"route\":\"code\"}\n```")).toEqual({ route: "code" });
    expect(parseStageResult("没有块")).toBeNull();
    expect(parseStageResult("```ownward-stage\n{坏\n```")).toBeNull();
  });
  test("自测只认真实退出码；同一段命令以最后一次为准；没认出 = null", () => {
    expect(testVerdict([{ label: "go test", scope: "./a", ok: false, trust: "exit" }, { label: "go test", scope: "./a", ok: true, trust: "exit" }])).toEqual({ passed: true, failed: [] });
    expect(testVerdict([{ label: "go test", scope: "./a", ok: false, trust: "exit" }])).toEqual({ passed: false, failed: ["./a"] });
    expect(testVerdict([{ label: "bun test", ok: null, trust: "none" }])).toBeNull();
  });
});

describe("下一步", () => {
  test("判断：answer 直接收尾，simple 跳过方案，code 写方案", () => {
    expect(nextStep(state(), run("triage", { route: "answer" }), conf)).toMatchObject({ kind: "stop", status: "answered" });
    expect(nextStep(state(), run("triage", { route: "simple" }), conf)).toEqual({ kind: "stage", stage: "implement" });
    expect(nextStep(state(), run("triage", { route: "code" }), conf)).toEqual({ kind: "stage", stage: "plan" });
  });
  test("判断：do（不改代码的活）进「实现」段办完就收尾，不走自测 / 评审 / 推 PR", () => {
    expect(nextStep(state(), run("triage", { route: "do" }), conf)).toEqual({ kind: "stage", stage: "implement" });
    const p: PipelineState = { ...state(run("triage", { route: "do" })), route: "do" };
    expect(nextStep(p, run("implement", { summary: "清单整理好了" }), conf)).toMatchObject({ kind: "stop", status: "answered" });
    // 实现段的指令换成「直接办完、不改代码」
    const prompt = stagePrompt("implement", promptContext(p, { task: "整理巡检必做清单" }));
    expect(prompt).toContain("不需要改仓库代码");
    expect(prompt).not.toContain("git commit");
    // 实现段还在跑：后面不会跑的段已经显示跳过，不显示「未开始」
    const live = pipelineNodes({ ...p, runs: [...p.runs, { stage: "implement", n: 1, startedAt: "t" }] });
    expect(Object.fromEntries(live.map((n) => [n.stage, n.state]))).toMatchObject({ triage: "done", plan: "skipped", implement: "running", test: "skipped", review: "skipped", ship: "skipped" });
    // 节点：判断、实现 done，其余跳过
    const nodes = pipelineNodes({ ...p, runs: [...p.runs, run("implement", { summary: "x" })], status: "answered" });
    expect(Object.fromEntries(nodes.map((n) => [n.stage, n.state]))).toMatchObject({ triage: "done", plan: "skipped", implement: "done", test: "skipped", review: "skipped", ship: "skipped" });
  });
  test("没结果块、没跑完、被人停掉：停下，不猜", () => {
    expect(nextStep(state(), run("plan", null), conf)).toMatchObject({ kind: "stop", status: "waiting" });
    expect(nextStep(state(), run("implement", {}, "failed"), conf)).toMatchObject({ kind: "stop", status: "waiting" });
    expect(nextStep(state(), run("review", {}, "interrupted"), conf)).toMatchObject({ kind: "stop", status: "stopped" });
  });
  test("自测：过了去评审；没过回修改；回修到上限停下；没测试要模型明说", () => {
    expect(nextStep(state(), run("test", {}), conf, { passed: true, failed: [] })).toEqual({ kind: "stage", stage: "review" });
    expect(nextStep(state(), run("test", {}), conf, { passed: false, failed: ["./a"] })).toMatchObject({ kind: "stage", stage: "fix", note: expect.stringContaining("./a") });
    const twoFixes = state(run("fix", {}, "done", { note: "自测：x" }), run("fix", {}, "done", { note: "自测：y" }));
    expect(nextStep(twoFixes, run("test", {}), conf, { passed: false, failed: ["./a"] })).toMatchObject({ kind: "stop", status: "waiting" });
    // 没认出结果是测量问题：重跑自测并点明跑法，不送去改代码；第二次还认不出就停
    const rerun = nextStep(state(), run("test", {}), conf, null);
    expect(rerun.kind === "stage" && rerun.stage).toBe("test");
    expect(nextStep(state(run("test", {}, "done", { note: "没认出测试结果：x" })), run("test", {}), conf, null)).toMatchObject({ kind: "stop", status: "waiting" });
    const p = promptContext(state(), { task: "x" }, "没认出测试结果：拼在了一起");
    expect(stagePrompt("test", p)).toContain("每条测试命令单独一次 Bash 调用");
    expect(stagePrompt("test", p)).toContain("上一次的问题");
    expect(nextStep(state(), run("test", { noTests: true }), conf, null)).toMatchObject({ kind: "stage", stage: "review", note: expect.stringContaining("没有可跑的测试") });
  });
  test("评审：pass 去 verify；changes 回修改；要改的轮数到上限停下（通过的那几轮不算）", () => {
    const changes = () => run("review", { verdict: "changes" });
    expect(nextStep(state(), run("review", { verdict: "pass" }), conf)).toEqual({ kind: "stage", stage: "verify" });
    expect(nextStep(state(changes()), changes(), conf)).toMatchObject({ kind: "stage", stage: "fix" });
    const three = state(changes(), changes(), changes());
    expect(nextStep(three, changes(), conf)).toMatchObject({ kind: "stop", status: "waiting" });
    expect(nextStep(state(changes(), run("review", { verdict: "pass" }), changes()), changes(), conf)).toMatchObject({ kind: "stage", stage: "fix" });
  });
});

describe("每段只带上一段的产物", () => {
  test("修改段拿到评审意见和方案，不带对话", () => {
    const p = state(run("plan", { plan: "改 a.go", verify: ["go test ./a"] }), run("review", { verdict: "changes", issues: [{ file: "a.go", problem: "漏了空值", fix: "判空" }] }));
    const c = promptContext(p, { task: "修 bug", branch: "ownward/x", startHead: "abc" }, "评审：要改");
    const text = stagePrompt("fix", c);   // 先取：bun 的 toMatchObject 会把匹配器写回对象
    expect(c.plan).toBe("改 a.go");
    expect(c.planVerify).toEqual(["go test ./a"]);
    expect(c.issues).toContain("漏了空值");
    expect(text).toContain("漏了空值");
    expect(text).toContain("git diff abc...HEAD");
    expect(text).toContain("不要 push");
  });
  test("评审段只读", () => expect(stagePrompt("review", { task: "x", base: "abc" })).toContain("只读"));
});

describe("方案评审", () => {
  test("要不要审：skip 优先；high 或文件数到阈值；0 = 都审；空字符串文件不算", () => {
    const c = pipelineConfig({});
    expect(c.planReviewMinFiles).toBe(4);
    expect(c.stages.planReview.model).toBe("opus");
    expect(needsPlanReview({ files: ["a", "b", "c"] }, c)).toBe(false);
    expect(needsPlanReview({ files: ["a", "b", "c", " "] }, c)).toBe(false);
    expect(needsPlanReview({ files: ["a", "b", "c", "d"] }, c)).toBe(true);
    expect(needsPlanReview({ risk: "high" }, c)).toBe(true);
    expect(needsPlanReview({ risk: "high" }, pipelineConfig({ skip: ["planReview"] }))).toBe(false);
    expect(needsPlanReview({}, pipelineConfig({ planReviewMinFiles: 0 }))).toBe(true);
    expect(pipelineConfig({ planReviewMinFiles: -1 }).planReviewMinFiles).toBe(4);
  });
  test("方案评审段只读、带方案与验收；要改时重写方案带上一版和意见、只改指出的地方", () => {
    const plan = run("plan", { plan: "在 plan() 里过滤命中项", acceptance: [{ id: "AC-1", check: "完成率按检查点算" }] });
    const pr = run("planReview", { verdict: "revise", issues: [{ where: "plan.go", problem: "过滤后会被自动关闭逻辑判成已修复", fix: "放到统计层" }] });
    const reviewText = stagePrompt("planReview", promptContext(state(plan), { task: "加忽略项" }));
    expect(reviewText).toContain("只读");
    expect(reviewText).toContain("在 plan() 里过滤命中项");
    expect(reviewText).toContain("AC-1：完成率按检查点算");
    const c = promptContext(state(plan, pr), { task: "加忽略项" }, PLAN_REVISE_NOTE);
    expect(c.planIssues).toBe("1. plan.go：过滤后会被自动关闭逻辑判成已修复（建议：放到统计层）");
    const again = stagePrompt("plan", c);
    expect(again).toContain("上一版方案：\n在 plan() 里过滤命中项");
    expect(again).toContain("只改评审指出的地方");
    // 第一次写方案不带这些
    expect(stagePrompt("plan", promptContext(state(), { task: "x" }))).not.toContain("上一版方案");
  });
  test("节点：没到要审的程度、实现已经开始 → 方案评审标跳过；简单任务也跳过", () => {
    const nodes = (p: PipelineState) => Object.fromEntries(pipelineNodes(p).map((n) => [n.stage, n.state]));
    expect(nodes({ ...state(run("triage", { route: "code" }), run("plan", { plan: "x" }), run("implement", {}, "done", { endedAt: undefined })), route: "code" }).planReview).toBe("skipped");
    expect(nodes({ ...state(run("triage", { route: "code" }), run("plan", { plan: "x" })), route: "code" }).planReview).toBe("pending");
    expect(nodes({ ...state(run("triage", { route: "simple" })), route: "simple" }).planReview).toBe("skipped");
  });
});

describe("已定事项与验收标准随单走", () => {
  const planned = run("plan", { plan: "改 a.go", verify: ["go test ./a"], settled: ["过期时限 7 天", "  ", 3], acceptance: [{ id: "AC-1", check: "传 draft 返回 400" }, "完成率按检查点算", { id: "AC-9" }] });
  test("方案段要求给出 settled / acceptance", () => {
    const text = stagePrompt("plan", { task: "x" });
    expect(text).toContain("settled");
    expect(text).toContain("acceptance");
  });
  test("读方案：空的、不是字符串的丢掉；没写 id 的按顺序补；没有 check 的丢掉", () => {
    expect(settledOf(planned.data.settled)).toEqual(["过期时限 7 天"]);
    expect(acceptanceOf(planned.data.acceptance)).toEqual([{ id: "AC-1", check: "传 draft 返回 400" }, { id: "AC-2", check: "完成率按检查点算" }]);
    expect(acceptanceOf(undefined)).toEqual([]);
  });
  test("实现、评审、修改三段都带上；评审要逐条判并查漂移", () => {
    const c = promptContext(state(planned), { task: "加忽略项", startHead: "abc" });
    for (const stage of ["implement", "review", "fix"] as const) {
      const text = stagePrompt(stage, c);
      expect(text).toContain("过期时限 7 天");
      expect(text).toContain("AC-1：传 draft 返回 400");
    }
    const review = stagePrompt("review", c);
    expect(review).toContain("drift");
    expect(review).toContain("uncovered");
    expect(review).toContain("verdict 必须是 changes");
  });
  test("老方案没有这两样：指令里不出现空标题，评审仍查需求原话的漂移", () => {
    const c = promptContext(state(run("plan", { plan: "改 a.go" })), { task: "x" });
    expect(c.settled).toBeUndefined();
    expect(c.acceptance).toBeUndefined();
    const review = stagePrompt("review", c);
    expect(review).not.toContain("已定事项（需求里说定的");
    expect(review).toContain("这次没有验收标准");
    expect(review).toContain("需求原话");
  });
  test("评审判定：认不出的状态当看不出；没 id 的丢掉", () => {
    expect(acceptanceResultsOf([{ id: "AC-1", status: "ok" }, { status: "pass" }, { id: "AC-2", status: "fail", evidence: "a.go:3 仍按问题数算" }])).toEqual([
      { id: "AC-1", status: "uncovered", evidence: "" }, { id: "AC-2", status: "fail", evidence: "a.go:3 仍按问题数算" }]);
  });
  test("写了 pass 却列了不成立 / 被改回去：回修改，修改段拿到这些条目；只有看不出的照样交付", () => {
    const bad = { verdict: "pass", issues: [], acceptance: [{ id: "AC-2", status: "fail", evidence: "恒为 0" }], drift: [{ what: "7 天改成了 30 天", where: "a.go:3" }] };
    expect(reviewBlockers(bad)).toEqual(["已定事项被改回去：7 天改成了 30 天（a.go:3）", "验收 AC-2 没过：恒为 0"]);
    expect(nextStep(state(), run("review", bad), conf)).toEqual({ kind: "stage", stage: "fix", note: CONTRADICT_NOTE });
    expect(nextStep(state(), run("review", { verdict: "pass", acceptance: [{ id: "AC-1", status: "uncovered" }] }), conf)).toEqual({ kind: "stage", stage: "verify" });
    const c = promptContext(state(planned, run("review", bad)), { task: "x" }, CONTRADICT_NOTE);
    expect(c.issues).toContain("7 天改成了 30 天");
    expect(c.issues).toContain("验收 AC-2 没过");
  });
  test("评审要改：意见和漂移、不成立的验收合在一张单里编号", () => {
    const d = { verdict: "changes", issues: [{ file: "b.go", problem: "漏判空" }], acceptance: [{ id: "AC-1", status: "fail" }] };
    const c = promptContext(state(planned, run("review", d)), { task: "x" }, "评审：要改");
    expect(c.issues).toBe("1. b.go：漏判空\n2. 验收 AC-1 没过");
  });
});

describe("规则可以编辑", () => {
  test("缺省上线 = 进 main 再进 release；integration 可以关；能跳过方案和评审", () => {
    expect(pipelineConfig(undefined)).toMatchObject({ releasedWhen: ["main", "release"], autoMergeIntegration: true, skip: [] });
    expect(pipelineConfig({ integrationBranch: "", releasedWhen: ["master"], skip: ["review", "implement"] })).toMatchObject({ integrationBranch: "", releasedWhen: ["master"], skip: ["review"] });
    const noPlan = pipelineConfig({ skip: ["plan"] }), noReview = pipelineConfig({ skip: ["review"] });
    expect(nextStep(state(), run("triage", { route: "code" }), noPlan)).toEqual({ kind: "stage", stage: "implement" });
    expect(nextStep(state(), run("test", {}), noReview, { passed: true, failed: [] })).toEqual({ kind: "stage", stage: "verify" });
  });
  test("上线按顺序都进了才算；只进了 main 不算", () => {
    const p: PipelineState = { ...state(), status: "done", reached: ["main"] };
    expect(releaseProgress(p, conf)).toEqual({ reached: ["main"], missing: ["release"], released: false });
    expect(releaseProgress({ ...p, reached: ["main", "release"] }, conf).released).toBe(true);
    expect(releaseProgress({ ...p, reached: [] }, pipelineConfig({ releasedWhen: [] })).released).toBe(false);   // 没配就只能手动标
  });
});

describe("一个需求一个任务：上线前的追加重新入线，上线后拒绝", () => {
  test("待上线 / 停下：从修改重来，追加的话进修改段的指令", () => {
    const p: PipelineState = { ...state(run("triage", { route: "simple" }), run("implement", {}), run("test", {}), run("review", { verdict: "pass" }), run("ship", {}), run("release", {})), status: "done", prUrl: "u" };
    expect(reopenForFollowUp(p, "按钮再往右挪一点", conf)).toEqual({ kind: "reopened", stage: "fix" });
    expect(p.status).toBe("running");
    const text = stagePrompt("fix", promptContext(p, { task: "加按钮" }, p.runs.at(-1)!.note));
    expect(text).toContain("按钮再往右挪一点");
  });
  test("查询答完了接着说：从判断重来，新话接在原需求后面", () => {
    const p: PipelineState = { ...state(run("triage", { route: "answer" })), status: "answered" };
    expect(reopenForFollowUp(p, "那就把它改成分页", conf)).toEqual({ kind: "reopened", stage: "triage" });
    expect(stagePrompt("triage", promptContext(p, { task: "列表有多少条" }))).toContain("后来追加的要求（和上面冲突时以这里为准）：\n- 那就把它改成分页");
  });
  test("答完了人在任务页接着问：接着会话聊，不重新入线；点「按流水线改」才重来，重来时清掉对话模式", () => {
    const p: PipelineState = { ...state(run("triage", { route: "answer" })), status: "answered", chatSince: "t0" };
    expect(chatsInSession(p)).toBe(true);
    expect(chatsInSession(p, true)).toBe(false);
    expect(reopenForFollowUp(p, "改成分页", conf)).toEqual({ kind: "reopened", stage: "triage" });
    expect(p.chatSince).toBeUndefined();   // 再答完、再接着问时重新带一次说明
    expect(chatsInSession(p)).toBe(false);  // 跑着：照旧记下
  });
  test("对话模式只给答完的：待上线 / 停下 / 跑着 / 已上线都不接着聊", () => {
    for (const status of ["done", "waiting", "stopped", "running"] as const) expect(chatsInSession({ ...state(), status })).toBe(false);
    expect(chatsInSession({ ...state(), status: "answered", released: true })).toBe(false);
    expect(chatsInSession(undefined)).toBe(false);
  });
  test("跑着：记下，后面每段都带上，不打断当前这一段", () => {
    const p = state(run("triage", { route: "code" }), { stage: "plan", n: 1, startedAt: "t" });
    expect(reopenForFollowUp(p, "别动数据库结构", conf)).toEqual({ kind: "noted" });
    expect(p.runs).toHaveLength(2);
    expect(stagePrompt("implement", promptContext(p, { task: "x" }))).toContain("后来追加的要求（和上面冲突时以这里为准）：\n- 别动数据库结构");
  });
  test("追加之后的每一段（尤其评审）都按追加后的需求判，不按原需求把追加的功能当偏离", () => {
    const p: PipelineState = { ...state(run("implement", {}), run("review", { verdict: "pass" })), status: "done" };
    reopenForFollowUp(p, "multiply 支持第三个可选参数 c", conf);
    p.runs.at(-1)!.endedAt = "t"; p.runs.push(run("test", {}), { stage: "review", n: 2, startedAt: "t" });
    const review = stagePrompt("review", promptContext(p, { task: "加 multiply(a, b)" }));
    expect(review).toContain("后来追加的要求（和上面冲突时以这里为准）：\n- multiply 支持第三个可选参数 c");
    expect(promptContext(p, { task: "x" }).issues).toBeUndefined();   // 不是刚追加的那段修改，不再当问题重复给
  });
  test("已上线：拒绝，新需求开新任务", () => {
    const p: PipelineState = { ...state(), status: "done", released: true };
    expect(reopenForFollowUp(p, "再加个字段", conf)).toMatchObject({ kind: "rejected", reason: expect.stringContaining("新任务") });
  });
  test("轮数上限从追加开始重新算：上一轮用满了评审，这次还能评审", () => {
    const old = [run("review", { verdict: "changes" }), run("review", { verdict: "changes" }), run("review", { verdict: "changes" })];
    const p = state(...old, run("fix", {}, "done", { followUp: "再改一下" }));
    expect(nextStep(p, run("review", { verdict: "changes" }), conf)).toMatchObject({ kind: "stage", stage: "fix" });
  });
});

describe("节点视图", () => {
  test("走到评审：前面完成、评审进行中、后面未开始；简单任务跳过方案", () => {
    const p: PipelineState = { ...state(run("triage", { route: "simple" }), run("implement", {}), run("test", {}), { stage: "review", n: 1, startedAt: "t" }), route: "simple" };
    const n = Object.fromEntries(pipelineNodes(p).map((x) => [x.stage, x.state]));
    expect(n).toMatchObject({ triage: "done", plan: "skipped", implement: "done", test: "done", review: "running", ship: "pending", release: "pending" });
    expect(pipelineNodes(p, { pendingApproval: true }).find((x) => x.stage === "review")?.state).toBe("waiting");
  });
  test("走完了：没用上的修改标跳过，待上线标等你", () => {
    const p: PipelineState = { ...state(run("triage", { route: "simple" }), run("implement", {}), run("test", {}), run("review", { verdict: "pass" }), run("ship", {}), run("release", {})), route: "simple", status: "done", integrated: true };
    const n = Object.fromEntries(pipelineNodes(p).map((x) => [x.stage, x.state]));
    expect(n).toMatchObject({ fix: "skipped", plan: "skipped", ship: "done", release: "waiting" });
  });
  test("停下等人：当前节点标等你", () => {
    const p: PipelineState = { ...state(run("triage", { route: "code" }), run("plan", null)), status: "waiting" };
    expect(pipelineNodes(p).find((x) => x.stage === "plan")?.state).toBe("waiting");
  });
});

describe("Kernel 段（verify / 推分支 / CI / 预发布）", () => {
  test("projects 归一化：项目名非空、命令只留非空字符串，两样都没有的项目丢掉", () => {
    expect(pipelineConfig({ projects: { a: { verify: " make v ", stage: "" }, b: { stage: "x" }, c: {}, "": { verify: "y" }, d: "bad" } }).projects).toEqual({ a: { verify: "make v" }, b: { stage: "x" } });
    expect(pipelineConfig({ projects: [] }).projects).toEqual({});
    expect(pipelineConfig(undefined).projects).toEqual({});
  });
  test("命令：登记的优先；verify 没登记认 verify.sh，别的不猜；预发布只认登记的；占位符换成引用过的值", () => {
    const c = pipelineConfig({ projects: { svc: { verify: "go test ./... && echo {branch}", stage: "deploy --from {integration} --branch {branch}" } } });
    expect(gateCommand(c, "verify", { project: "svc", branch: "ownward/x" }, true)).toEqual({ command: "go test ./... && echo 'ownward/x'" });
    expect(gateCommand(c, "stage", { project: "svc", branch: "feat/a-1" }, false)).toEqual({ command: "deploy --from 'integration' --branch 'feat/a-1'" });
    // 带 $、反引号、引号、空白的分支名不换进去（评审 LOW-4）：闸记失败、写原因
    for (const bad of ["a'b", "a$(x)", "a`x`", 'a"b', "a b", "a\\b", ""]) expect(gateCommand(c, "stage", { project: "svc", branch: bad }, false)).toMatchObject({ error: expect.stringContaining("{branch}") });
    expect(gateCommand(pipelineConfig({ projects: { svc: { verify: "make test" } } }), "verify", { project: "svc", branch: "a b" }, false)).toEqual({ command: "make test" });   // 没用占位符不管分支名
    expect(gateCommand(c, "verify", { project: "other" }, true)).toEqual({ command: "bash verify.sh" });
    expect(gateCommand(c, "verify", { project: "other" }, false)).toBeNull();
    expect(gateCommand(c, "stage", { project: "other" }, true)).toBeNull();
  });
  test("修改段的指令：verify 没过带命令和输出尾巴；CI 没过带检查名和 PR", () => {
    const p = state(run("verify", { passed: false, command: "bash verify.sh", exitCode: 1, tail: "FAIL x.test.ts" }), run("ci", { state: "fail", failed: ["build"], url: "https://github.com/o/r/pull/7" }));
    const v = stagePrompt("fix", promptContext(p, { task: "t" }, "verify：`bash verify.sh` 退出码 1"));
    expect(v).toContain("FAIL x.test.ts");
    expect(v).toContain("bash verify.sh");
    const ci = stagePrompt("fix", promptContext(p, { task: "t" }, "CI：没过的检查 build"));
    expect(ci).toContain("没过的检查 build");
    expect(ci).toContain("gh pr checks https://github.com/o/r/pull/7");
  });
  test("节点：没东西可做的 Kernel 段（没登记命令、PR 没有检查）标跳过；被规则跳过的评审标跳过", () => {
    const p = state(run("triage", { route: "simple" }), run("implement", {}), run("test", {}), run("verify", { skipped: true, reason: "x" }), run("ship", { prUrl: "u" }), run("ci", { state: "none" }), { stage: "stage", n: 1, startedAt: "t" });
    const n = Object.fromEntries(pipelineNodes(p).map((x) => [x.stage, x.state]));
    expect(n).toMatchObject({ review: "skipped", verify: "skipped", ship: "done", ci: "skipped", stage: "running", release: "pending" });
    const q = state(run("verify", { passed: false }), run("ci", { state: "fail" }));
    expect(Object.fromEntries(pipelineNodes(q).map((x) => [x.stage, x.state]))).toMatchObject({ verify: "done", ci: "done" });
  });
});

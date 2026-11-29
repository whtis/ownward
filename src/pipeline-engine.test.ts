// 路线脚本（prompts/pipelines/coding.js）+ 引擎重放 ≡ 原来的 nextStep 状态机。
// 每条用例给一段真实形状的记录（从判断开始、按 runner 的写法落的 run），同时问 nextStep 和 runScript，两边必须一样，
// 并且和 pipeline.test.ts 里对应用例的期望一致。差别只有一处，是有意的：被「重来」作废的那一次不算一轮（见最后一组）。
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { allowPipelineRoot, loadPipeline, planNext, pipelinePhases, runScript, stageLabel, type EngineStep, type PipelineScript, type RunnableStage } from "./pipeline-engine.ts";
import { CONTRADICT_NOTE, PLAN_REVISE_NOTE, nextStep, pipelineConfig, pipelineNodes, reopenForFollowUp, type Next, type PipelineConf, type PipelineState, type StageRun } from "./pipeline.ts";
import { advancePipeline, type PipelineIO } from "./pipeline-runner.ts";
import type { CommandDeps } from "./command-report.ts";
import type { WorkTask } from "./dispatch.ts";

const conf = pipelineConfig({ enabled: true, roles: ["erp"] });
const loaded = loadPipeline("coding.js");
if (!loaded.ok) throw new Error(`默认路线脚本加载不了：${(loaded as any).error}`);
const script = loaded.script;

// ---- 记录怎么造：和 runner 落盘的一样 ----
const R = (stage: StageRun["stage"], data: any, extra: Partial<StageRun> = {}): StageRun => ({ stage, n: 1, startedAt: "t", endedAt: "t", outcome: "done", data, summary: "s", ...extra });
const pass = { passed: true, verdict: { passed: true, failed: [] } };
const fail = (...failed: string[]) => ({ passed: false, verdict: { passed: false, failed } });
const triage = (route: string) => R("triage", { route });
const impl = R("implement", { summary: "改了" });
const fixT = (why = "./a") => R("fix", { summary: "修了" }, { note: `自测：测试没过：${why}` });
const fixR = R("fix", { summary: "修了" }, { note: "评审：要改" });
const reviewed = (verdict: string, extra: Partial<StageRun> = {}) => R("review", { verdict, issues: [] }, extra);
/** runner 在判断段结束时把路线写进 p.route（nextStep 的「实现」分支看它） */
function state(runs: StageRun[], extra: Partial<PipelineState> = {}): PipelineState {
  const route = [...runs].reverse().find((r) => r.stage === "triage" && r.data?.route)?.data.route;
  return { kind: "coding", status: "running", runs, ...(route ? { route } : {}), ...extra };
}
const toStep = (n: Next): EngineStep =>
  n.kind === "stage" ? { kind: "next", stage: n.stage, opts: n.note ? { note: n.note } : {} }
  : n.kind === "ship" ? { kind: "ship" }
  : n.status === "answered" ? { kind: "done", status: "answered", note: n.note }
  : { kind: "stop", status: n.status as "waiting" | "stopped", note: n.note };
/** 同一段记录问两边；返回脚本给的那一步 */
async function both(runs: StageRun[], c: PipelineConf = conf, extra: Partial<PipelineState> = {}): Promise<EngineStep> {
  const p = state(runs, extra), last = runs.at(-1)!;
  const verdict = last.stage === "test" ? (last.data?.verdict ?? null) : undefined;
  const legacy = toStep(nextStep(p, last, c, verdict));
  const engine = await runScript(script, { runs, conf: c });
  expect(engine).toEqual(legacy);
  return engine;
}

describe("四条路（判断段）", () => {
  test("answer 直接收尾；simple 跳过方案；code 写方案；do 进实现", async () => {
    expect(await both([triage("answer")])).toMatchObject({ kind: "done", status: "answered" });
    expect(await both([triage("simple")])).toEqual({ kind: "next", stage: "implement", opts: {} });
    expect(await both([triage("code")])).toEqual({ kind: "next", stage: "plan", opts: {} });
    expect(await both([triage("do")])).toEqual({ kind: "next", stage: "implement", opts: {} });
  });
  test("do：实现段办完就收尾，不走自测 / 评审 / 交付", async () => {
    expect(await both([triage("do"), R("implement", { summary: "清单整理好了" })])).toMatchObject({ kind: "done", status: "answered", note: "不涉及代码改动，办完了" });
  });
  test("code：方案写好进实现，方案空的停下；simple / code 实现完都去自测", async () => {
    expect(await both([triage("code"), R("plan", { plan: "改 a.go", verify: [] })])).toEqual({ kind: "next", stage: "implement", opts: {} });
    expect(await both([triage("code"), R("plan", { plan: "  " })])).toMatchObject({ kind: "stop", status: "waiting", note: "「方案」是空的" });
    expect(await both([triage("code"), R("plan", { plan: "x" }), impl])).toEqual({ kind: "next", stage: "test", opts: {} });
    expect(await both([triage("simple"), impl])).toEqual({ kind: "next", stage: "test", opts: {} });
  });
  test("认不出的路线：停下等人", async () => {
    expect(await both([triage("whatever")])).toMatchObject({ kind: "stop", status: "waiting", note: expect.stringContaining("whatever") });
  });
});

describe("结果读不出来：停下，不猜", () => {
  test("没结果块、没跑完、被人停掉", async () => {
    expect(await both([triage("code"), R("plan", null)])).toMatchObject({ kind: "stop", status: "waiting", note: expect.stringContaining("没有给出结果块") });
    expect(await both([triage("simple"), R("implement", {}, { outcome: "failed" })])).toMatchObject({ kind: "stop", status: "waiting" });
    expect(await both([triage("simple"), impl, R("test", pass), R("review", {}, { outcome: "interrupted" })])).toMatchObject({ kind: "stop", status: "stopped" });
    expect(await both([R("triage", null)])).toMatchObject({ kind: "stop", status: "waiting" });
  });
});

describe("自测", () => {
  const head = [triage("simple"), impl];
  test("过了去评审；没过回修改", async () => {
    expect(await both([...head, R("test", pass)])).toEqual({ kind: "next", stage: "review", opts: {} });
    expect(await both([...head, R("test", fail("./a"))])).toMatchObject({ kind: "next", stage: "fix", opts: { note: expect.stringContaining("./a") } });
    expect(await both([...head, R("test", fail("./a")), fixT()])).toEqual({ kind: "next", stage: "test", opts: {} });
  });
  test("回修到 maxTestRounds 停下；上限可以改", async () => {
    const twoFixes = [...head, R("test", fail()), fixT(), R("test", fail()), fixT(), R("test", fail("./a"))];
    expect(await both(twoFixes)).toMatchObject({ kind: "stop", status: "waiting", note: expect.stringContaining("自测 3 次都没过") });
    expect(await both(twoFixes, pipelineConfig({ maxTestRounds: 3 }))).toMatchObject({ kind: "next", stage: "fix" });
    expect(await both([...head, R("test", fail())], pipelineConfig({ maxTestRounds: 0 }))).toMatchObject({ kind: "stop", status: "waiting" });
  });
  test("回修次数整轮累计：评审打回之后的自测失败也算", async () => {
    const runs = [...head, R("test", fail()), fixT(), R("test", pass), reviewed("changes"), fixR, R("test", fail()), fixT(), R("test", fail())];
    expect(await both(runs)).toMatchObject({ kind: "stop", status: "waiting" });
  });
  test("没认出测试结果：重跑一次自测并点明跑法；第二次还认不出就停", async () => {
    const rerun = await both([...head, R("test", { passed: true })]);
    expect(rerun).toMatchObject({ kind: "next", stage: "test", opts: { note: expect.stringMatching(/^没认出/) } });
    expect(await both([...head, R("test", {}), R("test", {}, { note: "没认出测试结果：x" })])).toMatchObject({ kind: "stop", status: "waiting" });
    expect(await both([...head, R("test", {}), R("test", pass, { note: "没认出测试结果：x" })])).toEqual({ kind: "next", stage: "review", opts: {} });
  });
  test("没测试要模型明说：noTests 去评审，带上说明", async () => {
    expect(await both([...head, R("test", { noTests: true })])).toMatchObject({ kind: "next", stage: "review", opts: { note: expect.stringContaining("没有可跑的测试") } });
  });
  test("老记录里模型自己在结果块写了 verdict：不认，当没认出", async () => {
    expect(await runScript(script, { runs: [...head, R("test", { verdict: "pass" })], conf })).toMatchObject({ kind: "next", stage: "test", opts: { note: expect.stringMatching(/^没认出/) } });
  });
  test("自测段没有结果块、也没认出退出码：停下", async () => {
    expect(await both([...head, R("test", null)])).toMatchObject({ kind: "stop", status: "waiting", note: expect.stringContaining("没有给出结果块") });
  });
});

describe("方案评审", () => {
  const code = triage("code");
  // reviewPlan 由 runner 在方案段收尾时按规则算好记进结果（pipeline-runner.test.ts 覆盖）；路线只读它
  const big = R("plan", { plan: "改五个文件", files: ["a", "b", "c", "d", "e"], risk: "low", reviewPlan: true });
  const reviewedPlan = (verdict: string) => R("planReview", { verdict, issues: [{ where: "a.go", problem: "会被自动关闭逻辑误判" }] });
  test("按记下的 reviewPlan 走：true 才审；没记（老记录）不审", async () => {
    expect(await both([code, R("plan", { plan: "x", files: ["a"], reviewPlan: false })])).toEqual({ kind: "next", stage: "implement", opts: {} });
    expect(await both([code, big])).toEqual({ kind: "next", stage: "planReview", opts: {} });
    expect(await both([code, R("plan", { plan: "x", files: ["a", "b", "c", "d", "e"], risk: "high" })])).toEqual({ kind: "next", stage: "implement", opts: {} });
  });
  test("事后改了规则（阈值 / skip）不影响在跑的线：重放照记录走，不会和记录对不上", async () => {
    const small = R("plan", { plan: "x", files: ["a"], reviewPlan: false });
    for (const c of [pipelineConfig({ planReviewMinFiles: 0 }), pipelineConfig({ skip: ["planReview"] })]) {
      expect(await both([code, small, impl], c)).toEqual({ kind: "next", stage: "test", opts: {} });
      expect(await both([code, big, reviewedPlan("pass"), impl], c)).toEqual({ kind: "next", stage: "test", opts: {} });
    }
  });
  test("通过去实现；要改就按意见改一次方案，改完直接实现不再审", async () => {
    expect(await both([code, big, reviewedPlan("pass")])).toEqual({ kind: "next", stage: "implement", opts: {} });
    expect(await both([code, big, reviewedPlan("revise")])).toEqual({ kind: "next", stage: "plan", opts: { note: PLAN_REVISE_NOTE } });
    const revised = R("plan", { plan: "改过了", files: ["a", "b", "c", "d", "e"], risk: "high", reviewPlan: false }, { note: PLAN_REVISE_NOTE });
    expect(await both([code, big, reviewedPlan("revise"), revised])).toEqual({ kind: "next", stage: "implement", opts: {} });
    expect(await both([code, big, reviewedPlan("revise"), R("plan", { plan: " " }, { note: PLAN_REVISE_NOTE })])).toMatchObject({ kind: "stop", status: "waiting", note: "「方案」是空的" });
    expect(await both([code, big, reviewedPlan("revise"), revised, impl])).toEqual({ kind: "next", stage: "test", opts: {} });
  });
  test("认不出的结论：停下", async () => {
    expect(await both([code, big, reviewedPlan("maybe")])).toMatchObject({ kind: "stop", status: "waiting", note: expect.stringContaining("maybe") });
  });
});

describe("评审", () => {
  const head = [triage("simple"), impl, R("test", pass)];
  test("pass 去 verify；changes 回修改；修完再测", async () => {
    expect(await both([...head, reviewed("pass")])).toEqual({ kind: "next", stage: "verify", opts: {} });
    expect(await both([...head, reviewed("changes")])).toEqual({ kind: "next", stage: "fix", opts: { note: "评审：要改" } });
    expect(await both([...head, reviewed("changes"), fixR])).toEqual({ kind: "next", stage: "test", opts: {} });
    expect(await both([...head, reviewed("changes"), fixR, R("test", pass)])).toEqual({ kind: "next", stage: "review", opts: {} });
  });
  test("到 maxReviewRounds 轮还有意见：停下", async () => {
    const three = [...head, reviewed("changes"), fixR, R("test", pass), reviewed("changes"), fixR, R("test", pass), reviewed("changes")];
    expect(await both(three)).toMatchObject({ kind: "stop", status: "waiting", note: "评审 3 轮还有意见，停下等你" });
    expect(await both(three, pipelineConfig({ maxReviewRounds: 4 }))).toMatchObject({ kind: "next", stage: "fix" });
  });
  test("认不出的结论：停下", async () => {
    expect(await both([...head, reviewed("maybe")])).toMatchObject({ kind: "stop", status: "waiting", note: expect.stringContaining("maybe") });
  });
  test("写了 pass 却列了不成立的验收 / 被改回去的已定事项：按要改走；只有看不出的照样交付", async () => {
    const ac = (status: string) => R("review", { verdict: "pass", issues: [], acceptance: [{ id: "AC-1", status: "pass" }, { id: "AC-2", status }] });
    expect(await both([...head, ac("fail")])).toEqual({ kind: "next", stage: "fix", opts: { note: CONTRADICT_NOTE } });
    expect(await both([...head, R("review", { verdict: "pass", drift: [{ what: "7 天改成了 30 天", where: "a.go:3" }] })])).toEqual({ kind: "next", stage: "fix", opts: { note: CONTRADICT_NOTE } });
    expect(await both([...head, ac("uncovered")])).toEqual({ kind: "next", stage: "verify", opts: {} });
    // 修完照常再测再审；矛盾的那一轮也算一轮
    const fixC = R("fix", { summary: "修了" }, { note: CONTRADICT_NOTE });
    expect(await both([...head, ac("fail"), fixC])).toEqual({ kind: "next", stage: "test", opts: {} });
    const three = [...head, ac("fail"), fixC, R("test", pass), ac("fail"), fixC, R("test", pass), ac("fail")];
    expect(await both(three)).toMatchObject({ kind: "stop", status: "waiting", note: "评审 3 轮还有意见，停下等你" });
  });
  test("Codex 审不了换回 Claude：还是同一段记录，不多占轮数", async () => {
    const fallback = reviewed("changes", { provider: "claude", mutationId: "pipeline:t1:4:claude", note: "Codex 审不了（额度用完），这一轮换 Claude 审" });
    expect(await both([...head, fallback])).toEqual({ kind: "next", stage: "fix", opts: { note: "评审：要改" } });
    const twoCodex = [...head, reviewed("changes", { provider: "codex" }), fixR, R("test", pass), fallback];
    expect(await both(twoCodex, pipelineConfig({ maxReviewRounds: 3, stages: { review: { provider: "codex" } } }))).toMatchObject({ kind: "next", stage: "fix" });
  });
});

describe("这一轮的记录从评审开始（只剩评审记录的老数据，pipeline-runner.test.ts 的 codex 重启用例就是这样）", () => {
  test("直接接着评审：pass 去 verify，changes 回修改，修完自测", async () => {
    expect(await both([reviewed("pass", { provider: "codex" })])).toEqual({ kind: "next", stage: "verify", opts: {} });
    expect(await both([reviewed("changes")])).toEqual({ kind: "next", stage: "fix", opts: { note: "评审：要改" } });
    expect(await both([reviewed("changes"), fixR])).toEqual({ kind: "next", stage: "test", opts: {} });
    expect(await both([reviewed("changes"), fixR, R("test", pass)])).toEqual({ kind: "next", stage: "review", opts: {} });
  });
});

describe("规则可以编辑", () => {
  test("skip plan：code 直接实现；skip review：自测过了直接 verify", async () => {
    const noPlan = pipelineConfig({ skip: ["plan"] }), noReview = pipelineConfig({ skip: ["review"] });
    expect(await both([triage("code")], noPlan)).toEqual({ kind: "next", stage: "implement", opts: {} });
    expect(await both([triage("code"), impl], noPlan)).toEqual({ kind: "next", stage: "test", opts: {} });
    expect(await both([triage("simple"), impl, R("test", pass)], noReview)).toEqual({ kind: "next", stage: "verify", opts: {} });
    expect(await both([triage("simple"), impl, R("test", { noTests: true })], noReview)).toEqual({ kind: "next", stage: "verify", opts: {} });
  });
});

describe("交付前后的闸：verify → 推分支开 PR → CI → 合 integration + 预发布（Kernel 段）", () => {
  const head = [triage("simple"), impl, R("test", pass), reviewed("pass")];
  const next = (stage: RunnableStage, note?: string): EngineStep => ({ kind: "next", stage, opts: note ? { note } : {} });
  const vOk = R("verify", { passed: true, command: "bash verify.sh", exitCode: 0, tail: "ok" });
  const vBad = R("verify", { passed: false, command: "bash verify.sh", exitCode: 1, tail: "FAIL a.test.ts" });
  const vSkip = R("verify", { skipped: true, reason: "项目没有登记 verify 命令" });
  const pushed = R("ship", { prUrl: "https://github.com/o/r/pull/7", base: "integration" });
  const ciPass = R("ci", { state: "pass", url: "https://github.com/o/r/pull/7" });
  const ciFail = R("ci", { state: "fail", failed: ["build", "lint"], url: "https://github.com/o/r/pull/7" });
  const V_NOTE = "verify：`bash verify.sh` 退出码 1", CI_NOTE = "CI：没过的检查 build、lint";
  const fixV = R("fix", { summary: "修了" }, { note: V_NOTE }), fixC = R("fix", { summary: "修了" }, { note: CI_NOTE });
  test("都过了：verify → 推分支 → CI → 预发布 → 收尾；没登记命令 / 没有检查算跳过，照样往下走", async () => {
    expect(await both([...head, vOk])).toEqual(next("ship"));
    expect(await both([...head, vSkip])).toEqual(next("ship"));
    expect(await both([...head, vOk, pushed])).toEqual(next("ci"));
    expect(await both([...head, vOk, pushed, ciPass])).toEqual(next("stage"));
    expect(await both([...head, vOk, pushed, R("ci", { state: "none" })])).toEqual(next("stage"));
    expect(await both([...head, vOk, pushed, ciPass, R("stage", { passed: true, command: "make stage", exitCode: 0, tail: "" })])).toEqual({ kind: "ship" });
    expect(await both([...head, vOk, pushed, ciPass, R("stage", { skipped: true, reason: "没合进 integration，不跑预发布" })])).toEqual({ kind: "ship" });
  });
  test("没有产生提交：推分支段说 nothing，直接收尾，不等 CI、不预发布", async () => {
    expect(await both([...head, vOk, R("ship", { nothing: true })])).toEqual({ kind: "ship" });
  });
  test("verify 没过：回修改（note 以 verify 开头），修完 自测 → 评审 → verify", async () => {
    expect(await both([...head, vBad])).toEqual(next("fix", V_NOTE));
    expect(await both([...head, vBad, fixV])).toEqual(next("test"));
    expect(await both([...head, vBad, fixV, R("test", pass)])).toEqual(next("review"));
    expect(await both([...head, vBad, fixV, R("test", pass), reviewed("pass")])).toEqual(next("verify"));
    expect(await both([...head, vBad, fixV, R("test", pass), reviewed("pass"), vOk])).toEqual(next("ship"));
  });
  test("CI 没过：回修改（带没过的检查名），修完再走一遍，推到同一个 PR 再等 CI", async () => {
    const before = [...head, vOk, pushed];
    expect(await both([...before, ciFail])).toEqual(next("fix", CI_NOTE));
    expect(await both([...before, ciFail, fixC])).toEqual(next("test"));
    expect(await both([...before, ciFail, fixC, R("test", pass), reviewed("pass"), vOk])).toEqual(next("ship"));
    expect(await both([...before, ciFail, fixC, R("test", pass), reviewed("pass"), vOk, pushed])).toEqual(next("ci"));
    expect(await both([...before, ciFail, fixC, R("test", pass), reviewed("pass"), vOk, pushed, ciPass])).toEqual(next("stage"));
  });
  test("自测 / verify / CI 回修共用 maxTestRounds，到上限停下等人", async () => {
    const twice = [...head, vBad, fixV, R("test", pass), reviewed("pass"), vOk, pushed, ciFail, fixC, R("test", pass), reviewed("pass"), vBad];
    expect(await both(twice)).toMatchObject({ kind: "stop", status: "waiting", note: expect.stringContaining("已经回修 2 次") });
    expect(await both(twice, pipelineConfig({ maxTestRounds: 3 }))).toEqual(next("fix", V_NOTE));
    const mixed = [triage("simple"), impl, R("test", fail()), fixT(), R("test", pass), reviewed("pass"), vBad, fixV, R("test", pass), reviewed("pass"), vOk, pushed, ciFail];
    expect(await both(mixed)).toMatchObject({ kind: "stop", status: "waiting", note: expect.stringContaining("CI：没过的检查") });
  });
  test("评审轮数只数要改的：verify 回修之后那次通过的评审不占轮数", async () => {
    const runs = [triage("simple"), impl, R("test", pass), reviewed("changes"), fixR, R("test", pass), reviewed("pass"), vBad, fixV, R("test", pass), reviewed("changes")];
    expect(await both(runs)).toEqual(next("fix", "评审：要改"));
    expect(await both([...runs, fixR, R("test", pass), reviewed("changes")])).toMatchObject({ kind: "stop", note: "评审 3 轮还有意见，停下等你" });
  });
  test("预发布没过：已经合进 integration，不回修，停下等人，note 带输出最后几行", async () => {
    const r = await both([...head, vOk, pushed, ciPass, R("stage", { passed: false, command: "make stage", exitCode: 2, tail: "1\n2\n3\n4\n5\n6\nboom" })]);
    const note = (r as any).note as string;
    expect(r).toMatchObject({ kind: "stop", status: "waiting" });
    expect(note).toStartWith("预发布没过（`make stage` 退出码 2）");
    expect(note).toContain("boom");
    expect(note).not.toContain("\n1\n");
  });
  test("skip review：自测过了直接 verify，后面照样过闸", async () => {
    const noReview = pipelineConfig({ skip: ["review"] });
    expect(await both([triage("simple"), impl, R("test", pass), vBad], noReview)).toEqual(next("fix", V_NOTE));
    expect(await both([triage("simple"), impl, R("test", pass), vBad, fixV, R("test", pass)], noReview)).toEqual(next("verify"));
  });
  test("闸被人点了重来（CI 等太久停下 → 重来）：前一次作废，接着等", async () => {
    const timedOut = R("ci", null, { outcome: "failed", summary: "CI 等了 60 分钟还没出结果" });
    expect(await both([...head, vOk, pushed, timedOut])).toMatchObject({ kind: "stop", status: "waiting" });
    expect(await runScript(script, { runs: [...head, vOk, pushed, timedOut, ciPass], conf })).toEqual(next("stage"));
  });
});

describe("事后在设置页改了 skip：在跑的线照记录走（评审 HIGH-1）", () => {
  const verified = R("verify", { passed: true, command: "bash verify.sh", exitCode: 0, tail: "" });
  const skips = [pipelineConfig({ skip: ["planReview", "review"] }), pipelineConfig({ skip: ["planReview"] }), pipelineConfig({ skip: ["plan"] }), pipelineConfig({})];
  test("runner 记下的 skipReview / skipPlan：规则改前改后重放都走得通", async () => {
    const skipped = [R("triage", { route: "code", skipPlan: true }), impl, R("test", { ...pass, skipReview: true }), verified];
    const reviewed_ = [R("triage", { route: "code", skipPlan: false }), R("plan", { plan: "x", reviewPlan: false }), impl, R("test", { ...pass, skipReview: false }), reviewed("pass"), verified];
    for (const c of skips) {
      expect(await runScript(script, { runs: skipped, conf: c })).toEqual({ kind: "next", stage: "ship", opts: {} });
      expect(await runScript(script, { runs: reviewed_, conf: c })).toEqual({ kind: "next", stage: "ship", opts: {} });
      // 刚收尾、后面还没有记录的那一段：照记下的值走
      expect(await runScript(script, { runs: skipped.slice(0, 3), conf: c })).toEqual({ kind: "next", stage: "verify", opts: {} });
      expect(await runScript(script, { runs: reviewed_.slice(0, 4), conf: c })).toEqual({ kind: "next", stage: "review", opts: {} });
      expect(await runScript(script, { runs: skipped.slice(0, 1), conf: c })).toEqual({ kind: "next", stage: "implement", opts: {} });
    }
  });
  test("老记录没记：看紧跟着的是哪一段（没有评审记录但已经 verify / ship 了 = 当时跳过了）", async () => {
    const oldSkipped = [triage("simple"), impl, R("test", pass), verified];
    const oldReviewed = [triage("simple"), impl, R("test", pass), reviewed("pass"), verified];
    const oldNoPlan = [triage("code"), impl];
    for (const c of skips) {
      expect(await runScript(script, { runs: oldSkipped, conf: c })).toEqual({ kind: "next", stage: "ship", opts: {} });
      expect(await runScript(script, { runs: oldReviewed, conf: c })).toEqual({ kind: "next", stage: "ship", opts: {} });
      expect(await runScript(script, { runs: oldNoPlan, conf: c })).toEqual({ kind: "next", stage: "test", opts: {} });
    }
  });
});

describe("追加重新入线", () => {
  const delivered = [triage("simple"), impl, R("test", pass), reviewed("pass"), R("ship", null), R("release", null)];
  test("待上线后追加：从修改走，修完自测、评审，再过 verify 交付（上一轮是老路线也一样）", async () => {
    const p = state(delivered.map((r) => ({ ...r })), { status: "done" });
    expect(reopenForFollowUp(p, "按钮再往右挪一点", conf, "t")).toEqual({ kind: "reopened", stage: "fix" });
    const fx = { ...p.runs.at(-1)!, endedAt: "t", outcome: "done" as const, data: { summary: "挪了" } };
    const runs = [...p.runs.slice(0, -1), fx];
    expect(await both(runs)).toEqual({ kind: "next", stage: "test", opts: {} });
    expect(await both([...runs, R("test", pass)])).toEqual({ kind: "next", stage: "review", opts: {} });
    expect(await both([...runs, R("test", pass), reviewed("pass")])).toEqual({ kind: "next", stage: "verify", opts: {} });
  });
  test("轮数上限从追加开始重新算：上一轮用满了评审，这次还能评审", async () => {
    const used = [triage("simple"), impl, R("test", pass), reviewed("changes"), fixR, R("test", pass), reviewed("changes"), fixR, R("test", pass), reviewed("changes")];
    expect(await both(used)).toMatchObject({ kind: "stop" });
    const again = [...used, R("fix", { summary: "x" }, { followUp: "再改一下", note: "追加：再改一下" }), R("test", pass), reviewed("changes")];
    expect(await both(again)).toEqual({ kind: "next", stage: "fix", opts: { note: "评审：要改" } });
    // 自测回修的次数也从追加重新算
    const tests = [triage("simple"), impl, R("test", fail()), fixT(), R("test", fail()), fixT(), R("test", fail())];
    expect(await both([...tests, R("fix", {}, { followUp: "y" }), R("test", fail())])).toMatchObject({ kind: "next", stage: "fix" });
  });
  test("查询答完了接着说：从判断重来，新判断可以走别的路", async () => {
    const p = state([triage("answer")], { status: "answered" });
    expect(reopenForFollowUp(p, "那就把它改成分页", conf, "t")).toEqual({ kind: "reopened", stage: "triage" });
    const tr = { ...p.runs.at(-1)!, endedAt: "t", outcome: "done" as const, data: { route: "code" } };
    expect(await both([p.runs[0], tr])).toEqual({ kind: "next", stage: "plan", opts: {} });
  });
});

describe("从这一段重来（retry）/ 看门狗重跑 / 发不出去后继续", () => {
  test("没跑完停下 → 重来：前一次作废，从这一段接着走", async () => {
    expect(await both([triage("simple"), R("implement", {}, { outcome: "failed" }), impl])).toEqual({ kind: "next", stage: "test", opts: {} });
    expect(await both([triage("code"), R("plan", null), R("plan", { plan: "改" })])).toEqual({ kind: "next", stage: "implement", opts: {} });
    expect(await both([R("triage", {}, { outcome: "failed" }), triage("answer")])).toMatchObject({ kind: "done" });
  });
  test("轮数用满停下 → 重来：重来的那一次还是按用满了判", async () => {
    const full = [triage("simple"), impl, R("test", fail()), fixT(), R("test", fail()), fixT(), R("test", fail())];
    expect(await both([...full, R("test", pass)])).toEqual({ kind: "next", stage: "review", opts: {} });
    expect(await both([...full, R("test", fail())])).toMatchObject({ kind: "stop", status: "waiting" });
    const reviews = [triage("simple"), impl, R("test", pass), reviewed("changes"), fixR, R("test", pass), reviewed("changes"), fixR, R("test", pass), reviewed("changes")];
    expect(await both([...reviews, reviewed("pass")])).toEqual({ kind: "next", stage: "verify", opts: {} });
  });
  test("看门狗打断后重跑、发不出去（没结束）后重来：都接得上", async () => {
    expect(await both([triage("simple"), R("implement", {}, { outcome: "interrupted", watchdogRetry: true }), impl])).toEqual({ kind: "next", stage: "test", opts: {} });
    const unsent: StageRun = { stage: "implement", n: 1, startedAt: "t", attempts: 5 };
    expect(await runScript(script, { runs: [triage("simple"), unsent, impl], conf })).toEqual({ kind: "next", stage: "test", opts: {} });
  });
  test("有意的差别：被作废的那一次不算一轮（nextStep 会把它也数进去，早一轮停）", async () => {
    const runs = [triage("simple"), impl, R("test", fail()), R("fix", {}, { outcome: "failed", note: "自测：测试没过：./a" }), fixT(), R("test", fail())];
    expect(toStep(nextStep(state(runs), runs.at(-1)!, conf, runs.at(-1)!.data.verdict))).toMatchObject({ kind: "stop" });
    expect(await runScript(script, { runs, conf })).toMatchObject({ kind: "next", stage: "fix" });
  });
});

describe("记录和脚本对不上 / 脚本坏了：停下并说清楚", () => {
  const dir = mkdtempSync(join(tmpdir(), "ownward-pipeline-engine-")), unallow = allowPipelineRoot(dir);
  afterAll(() => { unallow(); rmSync(dir, { recursive: true, force: true }); });
  const file = (name: string, body: string) => { const f = join(dir, name); writeFileSync(f, body); return f; };
  const phases = `export const phases = [{ stage: "triage", label: "判断" }, { stage: "implement", label: "实现" }];\n`;

  test("记录里的段和脚本要的对不上（改过路线脚本）：停下，不瞎走", async () => {
    const other: PipelineScript = async ({ run }) => { await run("triage"); await run("implement"); };
    expect(await runScript(other, { runs: [triage("code"), R("plan", { plan: "x" })], conf })).toMatchObject({ kind: "stop", status: "stopped", note: expect.stringContaining("对不上") });
  });
  test("语法错：planNext 停下（stopped），note 里有文件名和第几行", async () => {
    const f = file("broken.js", `${phases}export default async function x({ run ) { return 1; }\n`);
    const r = await planNext([triage("simple")], pipelineConfig({ script: f }));
    const note = (r as any).note as string;   // 先取：bun 的 toMatchObject 会把匹配器写回对象
    expect(r).toMatchObject({ kind: "stop", status: "stopped" });
    expect(note).toContain("broken.js");
    expect(note).toContain("第 2 行");
  });
  test("没有 default export / 没有 phases / 读不到文件", async () => {
    expect(await planNext([], pipelineConfig({ script: file("nodefault.js", phases) }))).toMatchObject({ kind: "stop", status: "stopped", note: expect.stringContaining("export default") });
    expect(await planNext([], pipelineConfig({ script: file("nophases.js", "export default async () => {};\n") }))).toMatchObject({ kind: "stop", note: expect.stringContaining("phases") });
    expect(await planNext([], pipelineConfig({ script: join(dir, "nope.js") }))).toMatchObject({ kind: "stop", status: "stopped", note: expect.stringContaining("nope.js") });
  });
  test("脚本抛异常 / 走完没说下一步 / 要跑不认识的段：停下", async () => {
    const throws: PipelineScript = async ({ run }) => { const t = await run("triage"); throw new Error(`炸了 ${t.route}`); };
    expect(await runScript(throws, { runs: [triage("simple")], conf, file: "x.js" })).toMatchObject({ kind: "stop", status: "stopped", note: "x.js 出错：炸了 simple" });
    expect(await runScript(async ({ run }) => { await run("triage"); }, { runs: [triage("simple")], conf })).toMatchObject({ kind: "stop", note: expect.stringContaining("没说下一步") });
    expect(await runScript(async ({ run }) => { await run("deploy" as any); }, { runs: [], conf })).toMatchObject({ kind: "stop", note: expect.stringContaining("deploy") });
  });
  test("脚本吞了停住信号：以第一次停住为准", async () => {
    const swallow: PipelineScript = async ({ run, ship }) => { try { await run("triage"); await run("plan"); } catch { /* 不该这么写 */ } ship(); };
    expect(await runScript(swallow, { runs: [triage("code")], conf })).toEqual({ kind: "next", stage: "plan", opts: {} });
  });
  test("脚本只读：改 conf 抛错（冻结的），不影响 runner 的规则", async () => {
    const c = pipelineConfig({});
    const r = await runScript(async ({ conf }) => { (conf as any).maxTestRounds = 9; }, { runs: [], conf: c });
    expect(r).toMatchObject({ kind: "stop", status: "stopped" });
    expect(c.maxTestRounds).toBe(2);
  });
  test("坏脚本接到 runner：这条流水线停下（stopped），note 里有文件名和错误", async () => {
    const f = file("bad-runner.js", `${phases}export default async function (\n`);
    const T = (s: number) => new Date(Date.UTC(2026, 10, 3, 1, 0, s)).toISOString();
    const task = { id: "t1", task: "x", cwd: "/w", branch: "b", startHead: "a", pipeline: { kind: "coding", status: "running", runs: [{ stage: "triage", n: 1, mutationId: "m1", sent: true, startedAt: T(0) }] } } as unknown as WorkTask;
    const deps: CommandDeps = { tasks: () => [task], session: () => ({ id: "s" }), queued: () => false, command: (_s, m) => ({ commandId: m, createdAt: T(1) }), terminal: () => ({ type: "completed", at: T(9) }), state: async () => ({ messages: [{ role: "assistant", text: "好\n```ownward-stage\n{\"route\":\"simple\"}\n```", ts: T(5) }] }) };
    const announced: string[] = [];
    const io = { deps, now: () => Date.parse(T(10)), save: (_t: any, p: any) => { task.pipeline = p; }, start: async () => {}, ship: async () => ({ ok: true, note: "" }), announce: (_t: any, p: any) => { announced.push(p.status); } } as unknown as PipelineIO;
    expect(await advancePipeline(task, pipelineConfig({ script: f }), io)).toBe(true);
    const note = task.pipeline!.note!;
    expect(task.pipeline!.status).toBe("stopped");
    expect(note).toContain("bad-runner.js");
    expect(note).toContain("用不了");
    expect(announced).toEqual(["stopped"]);
  });
});

describe("节点条：顺序和名字来自脚本的 phases", () => {
  const dir = mkdtempSync(join(tmpdir(), "ownward-pipeline-phases-")), unallow = allowPipelineRoot(dir);
  afterAll(() => { unallow(); rmSync(dir, { recursive: true, force: true }); });
  test("默认脚本：十二个节点（评审之后是 verify / 推分支 / CI / 预发布），其余名字和原来一样", () => {
    expect(pipelinePhases("coding.js").map((p) => `${p.stage}:${p.label}`)).toEqual(["triage:判断", "plan:方案", "planReview:方案评审", "implement:实现", "test:自测", "review:评审", "fix:修改", "verify:verify", "ship:推分支 / PR", "ci:CI", "stage:预发布", "release:待上线"]);
    expect(stageLabel("review")).toBe("评审");
  });
  test("别的脚本可以少画几段；脚本改了下一次就用新的（不用重启）", () => {
    const f = join(dir, "lean.js");
    writeFileSync(f, `export const phases = [{ stage: "triage", label: "看一眼" }, { stage: "implement", label: "动手" }];\nexport default async () => {};\n`);
    const p = pipelinePhases(f);
    expect(p.map((x) => x.label)).toEqual(["看一眼", "动手"]);
    const nodes = pipelineNodes({ kind: "coding", status: "running", runs: [triage("simple")] }, { phases: p });
    expect(nodes.map((n) => [n.stage, n.label, n.state])).toEqual([["triage", "看一眼", "done"], ["implement", "动手", "pending"]]);
    writeFileSync(f, `export const phases = [{ stage: "triage", label: "改名了" }];\nexport default async () => {};\n`);
    utimesSync(f, new Date(), new Date(Date.now() + 5000));
    expect(loadPipeline(f).ok && (loadPipeline(f) as any).phases[0].label).toBe("改名了");
  });
  test("脚本坏了：节点条退回内置的 coding.js，照样画得出来", () => {
    const f = join(dir, "broken.js");
    writeFileSync(f, "export const phases = [\n");
    expect(pipelinePhases(f).map((p) => p.stage)).toEqual(["triage", "plan", "planReview", "implement", "test", "review", "fix", "verify", "ship", "ci", "stage", "release"]);
  });
});

// 评审第 3 条：脚本在 daemon 里跑——永不结束的 await 会让 sweeping 永远 true；脚本放在哪就等于谁能往 daemon 塞代码
describe("路线脚本执行安全", () => {
  const dir = mkdtempSync(join(tmpdir(), "ownward-pipeline-safety-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const phases = `export const phases = [{ stage: "triage", label: "判断" }];\n`;
  test("永不结束的 await：超时按 fatal 停下（stopped），之后再调 run() 也不认", async () => {
    let lateRun: Promise<unknown> | undefined;
    const hang: PipelineScript = async (api) => { await new Promise((r) => setTimeout(r, 300)); lateRun = api.run("triage").catch((e) => e); await new Promise(() => {}); };
    const started = Date.now();
    const r = await runScript(hang, { runs: [triage("simple")], conf, file: "hang.js", timeoutMs: 100 });
    expect(r).toMatchObject({ kind: "stop", status: "stopped" });
    expect((r as any).note).toContain("没结束");
    expect(Date.now() - started).toBeLessThan(2000);
    await new Promise((res) => setTimeout(res, 400));
    expect(await lateRun).not.toMatchObject({ outcome: "done" });
  });
  test("超时接到 runner：流水线停下并 announce（开 Action + 通知）", async () => {
    const unallow = allowPipelineRoot(dir);
    try {
      const f = join(dir, "hang-runner.js"); writeFileSync(f, `${phases}export default async function () { await new Promise(() => {}); }\n`);
      const T = (s: number) => new Date(Date.UTC(2026, 10, 3, 1, 0, s)).toISOString();
      const task = { id: "t2", task: "x", cwd: "/w", branch: "b", startHead: "a", pipeline: { kind: "coding", status: "running", runs: [{ stage: "triage", n: 1, mutationId: "m1", sent: true, startedAt: T(0) }] } } as unknown as WorkTask;
      const deps: CommandDeps = { tasks: () => [task], session: () => ({ id: "s" }), queued: () => false, command: (_s, m) => ({ commandId: m, createdAt: T(1) }), terminal: () => ({ type: "completed", at: T(9) }), state: async () => ({ messages: [{ role: "assistant", text: "好\n```ownward-stage\n{\"route\":\"simple\"}\n```", ts: T(5) }] }) };
      const announced: string[] = [];
      const io = { deps, now: () => Date.parse(T(10)), save: (_t: any, p: any) => { task.pipeline = p; }, start: async () => {}, ship: async () => ({ ok: true, note: "" }), announce: (_t: any, p: any) => { announced.push(p.status); } } as unknown as PipelineIO;
      expect(await advancePipeline(task, pipelineConfig({ script: f }), io)).toBe(true);
      expect(task.pipeline!.status).toBe("stopped");
      expect(task.pipeline!.note).toContain("没结束");
      expect(announced).toEqual(["stopped"]);
    } finally { unallow(); }
  }, 12_000);
  test("prompts/pipelines/ 之外的脚本不加载：停下并说明（不 require 它）", async () => {
    const marker = join(dir, "ran.txt");
    const f = join(dir, "outside.js"); writeFileSync(f, `require("fs").writeFileSync(${JSON.stringify(marker)}, "x");\n${phases}export default async () => {};\n`);
    const r = await planNext([triage("simple")], pipelineConfig({ script: f }));
    expect(r).toMatchObject({ kind: "stop", status: "stopped" });
    expect((r as any).note).toContain("prompts/pipelines/");
    expect(require("fs").existsSync(marker)).toBeFalse();
    // 相对名用 .. 爬出去也不行
    expect((await planNext([], pipelineConfig({ script: "../owner.md" }))) as any).toMatchObject({ kind: "stop", note: expect.stringContaining("prompts/pipelines/") });
    expect(loadPipeline("coding.js").ok).toBeTrue();   // 内置的照常
  });
  test("脚本运行时异常：note 带文件名和第几行", async () => {
    const unallow = allowPipelineRoot(dir);
    try {
      const f = join(dir, "throws.js");
      writeFileSync(f, `${phases}export default async function ({ run }) {\n  await run("triage");\n  throw new Error("炸了");\n}\n`);
      const r = await planNext([triage("simple")], pipelineConfig({ script: f }));
      const note = (r as any).note as string;
      expect(r).toMatchObject({ kind: "stop", status: "stopped" });
      expect(note).toContain("throws.js");
      expect(note).toContain("炸了");
      expect(note).toContain("第 4 行");
    } finally { unallow(); }
  });
});

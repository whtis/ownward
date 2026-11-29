// 看板详情：产物只挑人要看的字段，截断长文本；没走流水线的任务 pipeline 为 null
import { describe, expect, test } from "bun:test";
import { stageArtifacts, workItemView } from "./work-item.ts";
import { pipelineConfig } from "./pipeline.ts";
import type { WorkTask } from "./dispatch.ts";

const conf = pipelineConfig({ enabled: true, roles: ["*"] });
const base = { id: "t1", project: "erp", projectDir: "/r", cwd: "/w", task: "给客户列表加分页\n前端也要改", status: "running", startedAt: "2026-11-03T01:00:00Z", roleName: "ERP", roleId: "erp" } as unknown as WorkTask;

describe("看板详情", () => {
  test("每段只给人要看的产物", () => {
    expect(stageArtifacts({ stage: "plan", n: 1, startedAt: "", data: { plan: "改 handler", verify: ["go test ./...", 3], secret: "x" } })).toEqual({ plan: "改 handler", verify: ["go test ./..."] });
    expect(stageArtifacts({ stage: "test", n: 1, startedAt: "", data: { passed: true, verdict: { passed: false, failed: ["./a"] } } })).toEqual({ verdict: { passed: false, failed: ["./a"] } });
    expect(stageArtifacts({ stage: "review", n: 2, startedAt: "", data: { verdict: "changes", issues: [{ file: "a.go", problem: "没判空", fix: "判空", extra: 1 }] } })).toEqual({ verdict: "changes", issues: [{ file: "a.go", problem: "没判空", fix: "判空" }] });
    expect(stageArtifacts({ stage: "implement", n: 1, startedAt: "", data: null })).toEqual({});
    expect(stageArtifacts({ stage: "planReview", n: 1, startedAt: "", data: { verdict: "revise", issues: [{ where: "plan.go", problem: "会误判", fix: "放统计层" }] } })).toEqual({ verdict: "revise", issues: [{ file: "plan.go", problem: "会误判", fix: "放统计层" }] });
    // 已定事项、验收标准（方案）与逐条判定、被改回去的（评审）也给人看
    expect(stageArtifacts({ stage: "plan", n: 1, startedAt: "", data: { plan: "p", settled: ["7 天"], acceptance: [{ id: "AC-1", check: "返回 400" }] } })).toEqual({ plan: "p", settled: ["7 天"], criteria: [{ id: "AC-1", check: "返回 400" }] });
    expect(stageArtifacts({ stage: "review", n: 1, startedAt: "", data: { verdict: "pass", acceptance: [{ id: "AC-1", status: "uncovered", evidence: "没测试" }], drift: [] } })).toEqual({ verdict: "pass", acceptance: [{ id: "AC-1", status: "uncovered", evidence: "没测试" }] });
    expect(String(stageArtifacts({ stage: "plan", n: 1, startedAt: "", data: { plan: "x".repeat(9000) } }).plan).length).toBe(8001);
  });
  test("流水线任务：节点、时间线、待上线进度；没走流水线的 pipeline 为 null", () => {
    const t = { ...base, pipeline: { kind: "coding", status: "done", route: "simple", prUrl: "https://github.com/o/r/pull/7", runs: [
      { stage: "triage", n: 1, startedAt: "2026-11-03T01:00:00Z", endedAt: "2026-11-03T01:01:00Z", outcome: "done", model: "sonnet", data: { route: "simple", reason: "小改" } },
      { stage: "implement", n: 1, startedAt: "2026-11-03T01:01:00Z", endedAt: "2026-11-03T01:09:00Z", outcome: "done", model: "opus", summary: "加了分页", data: { summary: "加了分页", files: ["a.go"] } },
      { stage: "review", n: 1, startedAt: "2026-11-03T01:10:00Z", endedAt: "2026-11-03T01:12:00Z", outcome: "done", model: "codex", provider: "codex", data: { verdict: "pass", issues: [] } },
    ] } } as unknown as WorkTask;
    const v = workItemView(t, { conf, finalText: "做完了", pending: 0 });
    expect(v).toMatchObject({ title: "给客户列表加分页", roleName: "ERP", final: "做完了" });
    expect(v.pipeline!.runs.map((r) => `${r.label}:${r.model}`)).toEqual(["判断:sonnet", "实现:opus", "评审:codex"]);
    expect(v.pipeline!.runs[1].artifacts).toEqual({ summary: "加了分页", files: ["a.go"] });
    expect(v.pipeline!.runs[2]).toMatchObject({ provider: "codex", artifacts: { verdict: "pass" } });
    expect(v.pipeline!.release).toMatchObject({ released: false, releasedWhen: ["main", "release"] });
    expect(v.pipeline!.nodes.find((n) => n.stage === "release")!.state).toBe("waiting");
    expect(workItemView(base, { conf }).pipeline).toBeNull();
  });
});

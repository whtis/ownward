// 工作看板「一件事」的详情（最早是 V2 旧 web/board.js 的详情页；GET /api/work/items/:id，旧 /api/work/item?id= 保留一个版本）：
// 结论放最上面，节点可以点开看那一段的产物，时间线按段排。只读，不碰会话。
// 产物只挑人要看的字段（方案、要跑的测试、改了哪些文件、自测过没过、评审意见、没改的理由），其余结构化结果不往前端送。
import type { WorkTask } from "./dispatch.ts";
import { acceptanceOf, acceptanceResultsOf, driftOf, pipelineNodes, releaseProgress, settledOf, type PipelineConf, type StageRun } from "./pipeline.ts";
import { stageLabel } from "./pipeline-engine.ts";

const clip = (v: unknown, n: number) => (typeof v === "string" ? (v.length > n ? `${v.slice(0, n)}…` : v) : undefined);
const strs = (v: unknown, n = 20, each = 400) => (Array.isArray(v) ? v.filter((x) => typeof x === "string").slice(0, n).map((x) => clip(x, each)!) : undefined);

/** 一段的产物：只留人看得懂、用得上的 */
export function stageArtifacts(r: StageRun): Record<string, unknown> {
  const d = r.data && typeof r.data === "object" ? r.data : {}, out: Record<string, unknown> = {};
  const put = (k: string, v: unknown) => { if (v !== undefined && !(Array.isArray(v) && !v.length) && v !== "") out[k] = v; };
  switch (r.stage) {
    case "triage": put("route", clip(d.route, 20)); put("reason", clip(d.reason, 400)); break;
    case "plan": put("plan", clip(d.plan, 8000)); put("verify", strs(d.verify)); put("settled", settledOf(d.settled)); put("criteria", acceptanceOf(d.acceptance)); break;
    case "implement": case "fix":
      put("summary", clip(d.summary, 1000)); put("files", strs(d.files, 40, 200));
      put("declined", Array.isArray(d.declined) ? d.declined.slice(0, 10).map((x: any) => ({ issue: clip(x?.issue, 300) ?? "", why: clip(x?.why, 300) ?? "" })) : undefined); break;
    case "test":
      if (d.verdict && typeof d.verdict === "object") put("verdict", { passed: d.verdict.passed === true, failed: strs(d.verdict.failed) ?? [] });
      put("noTests", d.noTests === true ? true : undefined); put("failures", strs(d.failures)); break;
    case "planReview":   // 和评审同一个形状给前端（where 放进 file），前端不用另写一套
      put("verdict", clip(d.verdict, 20));
      put("issues", Array.isArray(d.issues) ? d.issues.slice(0, 20).map((x: any) => ({ file: clip(x?.where, 200) ?? "", problem: clip(x?.problem, 600) ?? "", fix: clip(x?.fix, 600) ?? "" })) : undefined); break;
    case "review":
      put("verdict", clip(d.verdict, 20));
      put("issues", Array.isArray(d.issues) ? d.issues.slice(0, 20).map((x: any) => ({ file: clip(x?.file, 200) ?? "", problem: clip(x?.problem, 600) ?? "", fix: clip(x?.fix, 600) ?? "" })) : undefined);
      put("acceptance", acceptanceResultsOf(d.acceptance)); put("drift", driftOf(d.drift)); break;
    // Kernel 段：检查页直接读这几样（web/src/work/card-model.ts checkRows）
    case "verify": case "stage":
      if (d.skipped === true) { put("skipped", true); put("reason", clip(d.reason, 200)); break; }
      if (typeof d.passed === "boolean") put("passed", d.passed);
      put("command", clip(d.command, 400)); put("exitCode", typeof d.exitCode === "number" ? d.exitCode : d.exitCode === null ? null : undefined); put("tail", clip(d.tail, 8000)); break;
    case "ship": put("prUrl", clip(d.prUrl, 400)); put("base", clip(d.base, 200)); put("nothing", d.nothing === true ? true : undefined); break;
    case "ci": put("state", clip(d.state, 20)); put("failed", strs(d.failed, 30, 200)); put("url", clip(d.url, 400)); break;
  }
  return out;
}

export interface WorkItemOpts { conf: PipelineConf; finalText?: string; pending?: number; turn?: string }
export function workItemView(t: WorkTask, o: WorkItemOpts) {
  const pl = t.pipeline as WorkTask["pipeline"] | undefined, a = t as any;
  return {
    id: t.id, title: t.title || String(t.task || "").split("\n")[0].slice(0, 120), task: clip(t.task, 8000) ?? "",
    roleName: a.roleName ?? "", roleId: a.roleId ?? "", project: t.project, projectDir: t.projectDir ?? "", branch: t.branch ?? "", kind: a.kind ?? "",
    status: t.status, exitCode: t.exitCode, startedAt: t.startedAt, endedAt: t.endedAt ?? "",
    pending: o.pending ?? 0, turn: o.turn ?? "",
    final: clip(o.finalText, 64_000) ?? "",
    pipeline: pl ? {
      status: pl.status, route: pl.route ?? "", note: pl.note ?? "", prUrl: pl.prUrl ?? "", base: pl.base ?? "", integrated: !!pl.integrated,
      released: !!pl.released, releasedAt: pl.releasedAt ?? "", release: { ...releaseProgress(pl, o.conf), releasedWhen: o.conf.releasedWhen },
      nodes: pipelineNodes(pl, { pendingApproval: (o.pending ?? 0) > 0 }),
      runs: pl.runs.map((r) => ({
        stage: r.stage, label: stageLabel(r.stage), n: r.n, model: r.model ?? "", provider: r.provider ?? "",
        startedAt: r.startedAt, endedAt: r.endedAt ?? "", outcome: r.outcome ?? "", note: r.note ?? "",
        followUp: clip(r.followUp, 600) ?? "", summary: clip(r.summary, 6000) ?? "", artifacts: stageArtifacts(r),
      })),
      addenda: (pl.addenda ?? []).map((x) => ({ at: x.at, text: clip(x.text, 600) })),
    } : null,
  };
}

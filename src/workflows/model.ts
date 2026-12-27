import type { Scope } from "../paths.ts";
import type { QaCheckItem } from "../rooms/types.ts";
import type { Candidate, ReleaseTarget } from "./release.ts";

export const labels = {
  intake: "需求收集", spec: "需求分析", dev: "研发", test: "研发自测",
  qa: "独立测试", assess: "上线评估", release: "上线",
} as const;
export type Step = keyof typeof labels;
export const steps = Object.keys(labels) as Step[];
export type Model = { provider: "claude" | "codex" | "agy"; model: string; effort: string };
export type Models = Record<Step, Model>;
export type Project = { roleId: string; roleName: string; scope: Scope; project: string; dir: string };
export type Template = Project & { revision: number; models: Models };
export type ReadNode = { name: string; instruction: string; model: Model };
export type ReadPlan = { id: string; name: string; revision: number; nodes: ReadNode[] };

// 程序动作也独立登记。尤其不能因收到「评估通过」就把预发布当作已上线。
export type Operation = Step | "verify" | "preview" | "promote" | "custom";
export function stepOf(op: Operation): Step {
  // 自定义流程所有节点复用只读分析席位。节点名不能选择席位或触发内置操作。
  if (op === "custom") return "spec";
  return op === "verify" ? "test" : op === "preview" ? "assess" : op === "promote" ? "release" : op;
}
export type Attempt = {
  id: string; op: Operation; step: Step; startedAt: string; status: "running" | "passed" | "failed" | "blocked";
  summary: string; branch?: string; taskId?: string; commandId?: string; sha?: string; model?: string; provider?: string;
  checks?: QaCheckItem[]; nodeIndex?: number;
};
export type Item = Project & {
  id: string; revision: number; updatedAt: string; text: string;
  status: "draft" | "queued" | "running" | "blocked" | "unknown" | "approval" | "cancelled" | "done";
  templateRevision?: number; models?: Models; roomId?: string; reason?: string; note?: string;
  plan?: ReadPlan; cursor?: number; source?: "lark";
  attempts: Attempt[]; next?: Operation; rejects: number;
  previous?: { base: string; devSha: string };
  brief?: string; criteria?: string[]; target?: ReleaseTarget; base?: string; files?: string[];
  candidate?: Candidate; actionId?: string; approved?: { actionId: string; sha: string; via: string; at: string };
};
export type Outcome = {
  status: "pass" | "fail" | "blocked" | "unknown"; summary: string;
  criteria?: string[]; checks?: QaCheckItem[]; target?: ReleaseTarget; base?: string; files?: string[];
  candidate?: Candidate; stale?: boolean;
};
export const now = () => new Date().toISOString();
export const describe = (err: unknown) => (err instanceof Error ? err.message : String(err)).slice(0, 1500);
export const sameProject = (a: Project, b: Project) => a.roleId === b.roleId && a.dir === b.dir
  && a.scope === b.scope && a.project === b.project;
export class WorkflowError extends Error {
  constructor(message: string, readonly status = 409) { super(message); }
}
function parseModel(m: Model, title: string): Model {
  if (!m || !["claude", "codex", "agy"].includes(m.provider) || typeof m.model !== "string"
    || !m.model.trim() || ["auto", "default"].includes(m.model.trim().toLowerCase()) || m.model.length > 128
    || typeof m.effort !== "string" || m.effort.length > 32) {
    throw new WorkflowError(`请为「${title}」选择具体模型`, 400);
  }
  return { provider: m.provider, model: m.model.trim(), effort: m.effort.trim() };
}
export function parseModels(input: unknown): Models {
  const result = {} as Models;
  for (const step of steps) result[step] = parseModel((input as Models)?.[step], labels[step]);
  return result;
}

export function parsePlan(body: Record<string, unknown>): ReadPlan {
  const { name, nodes, revision, id } = body;
  if (typeof id !== "string" || !/^[a-zA-Z0-9_-]{8,80}$/.test(id) || typeof revision !== "number" || !Number.isSafeInteger(revision)
    || revision < 0 || typeof name !== "string" || !name.trim() || name.length > 50 || !Array.isArray(nodes)
    || !nodes.length || nodes.length > 12) throw new WorkflowError("请填写模板名和 1 至 12 个只读节点", 400);
  return { id, revision: revision + 1, name: name.trim(), nodes: nodes.map(n => {
    if (typeof n?.name !== "string" || !n.name.trim() || n.name.length > 50 || typeof n.instruction !== "string"
      || !n.instruction.trim() || n.instruction.length > 2000) throw new WorkflowError("请填写每个节点的名称和任务说明", 400);
    return { name: n.name.trim(), instruction: n.instruction.trim(), model: parseModel(n.model, n.name) };
  }) };
}

export function attemptModel(x: Item, a: Attempt) {
  if (x.plan || a.op === "custom") {
    const node = x.plan?.nodes[a.nodeIndex!];
    if (!node || a.op !== "custom" || a.step !== "spec" || a.nodeIndex !== x.cursor) throw new WorkflowError("自定义节点已变化");
    return node.model;
  }
  return x.models![a.step];
}

export function itemView(x: Item) {
  return {
    id: x.id, roleId: x.roleId, project: x.project, revision: x.revision, updatedAt: x.updatedAt,
    text: x.text, status: x.status, step: x.next && stepOf(x.next), roomId: x.roomId,
    models: x.models, reason: x.reason, attempts: x.attempts, canRetry: x.status === "blocked",
    plan: x.plan, cursor: x.cursor, source: x.source,
    candidate: x.candidate && { sha: x.candidate.commit, url: x.candidate.url },
  };
}

export function queue(x: Item, next: Operation, reason?: string) {
  x.next = next;
  x.status = "queued";
  x.reason = reason;
  if (next !== "promote") {
    delete x.approved;
    delete x.actionId;
  }
  if (["dev", "verify", "test", "qa", "preview"].includes(next)) delete x.candidate;
}

export function hold(x: Item, reason: string, unknown = false) {
  x.reason = reason;
  x.status = unknown ? "unknown" : "blocked";
  delete x.approved;
  delete x.actionId;
  if (x.next === "promote") x.next = "preview";
}

// 旧工作树保留供核对。下一次人工重试从最新 master 建新树，不在已验收提交上合并。
export function invalidateCandidate(x: Item, message: string) {
  if (x.base && x.target) x.previous = { base: x.base, devSha: x.target.devSha };
  delete x.target;
  delete x.base;
  delete x.files;
  queue(x, "dev");
  hold(x, message + "。重试会从最新主干重新研发、自测并独立验收");
}

// 当前轮已取得确定终态才允许执行此转换。旧任务、迟到的命令不写下一轮结果。
export function finish(x: Item, attempt: Attempt, result: Outcome) {
  attempt.summary = result.summary;
  attempt.status = result.status === "pass" ? "passed" : result.status === "fail" ? "failed" : "blocked";
  if (result.checks) attempt.checks = result.checks;
  if (result.status === "unknown" || result.status === "blocked") {
    if (result.stale) return invalidateCandidate(x, result.summary);
    return hold(x, result.summary, result.status === "unknown");
  }
  if (result.status === "fail") {
    if (["verify", "test", "qa"].includes(attempt.op)) {
      queue(x, "dev", result.summary);
      if (x.rejects >= 2) return hold(x, "已自动返工两次，请核对后再继续。 " + result.summary);
      x.rejects++;
    } else hold(x, result.summary);
    return;
  }

  switch (attempt.op) {
    case "custom":
      if (!x.plan || x.cursor === undefined || attempt.nodeIndex !== x.cursor || !x.plan.nodes[x.cursor]
        || !x.base || attempt.sha !== x.base) throw new WorkflowError("只读节点或检出版本不匹配");
      if (x.cursor + 1 < x.plan.nodes.length) {
        x.cursor++;
        return queue(x, "custom");
      }
      x.status = "done";
      x.reason = result.summary;
      return;
    case "intake": x.brief = result.summary; return queue(x, "spec");
    case "spec":
      if (!result.criteria?.length) throw new WorkflowError("需求缺少验收标准");
      x.criteria = result.criteria;
      return queue(x, "dev");
    case "dev":
      if (!result.target || !result.files?.length || !result.base) throw new WorkflowError("缺少研发提交");
      delete x.previous;
      x.target = result.target;
      attempt.branch = x.target.branch;
      x.files = result.files;
      x.base = result.base;
      attempt.sha = x.target.devSha;
      return queue(x, "verify");
    case "verify": return queue(x, "test");
    case "test": return queue(x, "qa");
    case "qa":
      if (!x.criteria?.length || !x.target || attempt.sha !== x.target.devSha || result.checks?.length !== x.criteria.length
        || x.criteria.some((_, i) => !result.checks?.some(c => c.id === `AC-${i+1}` && c.status === "pass" && c.evidence.trim()))) {
        throw new WorkflowError("独立测试证据不完整或版本不符");
      }
      return queue(x, "preview");
    case "preview":
      if (!result.candidate || result.candidate.commit !== x.target?.devSha) throw new WorkflowError("候选提交发生变化，须重新测试");
      x.candidate = result.candidate;
      return queue(x, "assess");
    case "assess": return queue(x, "release");
    case "release":
      if (!x.candidate || x.candidate.commit !== x.target?.devSha) throw new WorkflowError("候选版本无效");
      x.status = "approval";
      x.reason = "等待你确认上线";
      x.actionId = `workflow-release:${attempt.id}:${x.roomId}`;
      return;
    case "promote":
      if (!x.approved || x.approved.sha !== x.candidate?.commit) throw new WorkflowError("未获该版本的批准");
      x.status = "done";
      x.reason = result.summary;
  }
}

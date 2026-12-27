import { capOf, modelDisplayName, providerEnabled, type Caps } from "../new/catalog.ts";

export const STEPS = {
  intake: "需求收集", spec: "需求分析", dev: "进入研发", test: "研发自测",
  qa: "独立 QA 测试", assess: "上线评估", release: "上线",
} as const;
export type Step = keyof typeof STEPS;
export const steps = Object.keys(STEPS) as Step[];
export const STATUS = {
  draft: "草稿", queued: "排队中", running: "进行中", blocked: "已阻塞",
  approval: "待放行", unknown: "待核实", done: "已上线", cancelled: "已取消",
};
export const ATTEMPT = { running: "进行中", passed: "通过", failed: "失败", blocked: "已阻塞" };
export const OPERATION = {
  ...STEPS, custom: "只读节点", verify: "自动验证", preview: "预发布验证", release: "准备发布说明", promote: "生产上线",
};
export const CHECK = { pass: "通过", fail: "失败", blocked: "已阻塞" };

const providers = ["claude", "codex", "agy"] as const;
export type Model = { provider: typeof providers[number]; model: string; effort: string };
export type Models = Record<Step, Model>;
export type ReadPlan = {
  id: string; revision: number; name: string;
  nodes: { name: string; instruction: string; model: Model }[];
};
export type Project = {
  roleId: string; project: string; roleName: string; scope: string; dir: string; models?: Models; revision: number;
  plans?: ReadPlan[];
};
export type WorkflowItem = {
  id: string; roleId: string; project: string; text: string; updatedAt: string; revision: number;
  status: keyof typeof STATUS; step?: Step; roomId?: string; reason?: string; models?: Models;
  plan?: ReadPlan; cursor?: number; source?: "lark";
  attempts: {
    step: Step; op: keyof typeof OPERATION; status: keyof typeof ATTEMPT; summary: string;
    sha?: string; taskId?: string; model?: string; provider?: string; nodeIndex?: number;
    checks?: { id: string; title: string; status: keyof typeof CHECK; evidence: string }[];
  }[];
  candidate?: { sha: string; url: string };
  canRetry: boolean;
};
export type Snapshot = { blocked: string; projects: Project[]; items: WorkflowItem[] };
export type Action =
  | { action: "configure"; roleId: string; models: Models; revision: number }
  | { action: "draft"; roleId: string; text: string; id: string; revision: number }
  | ({ action: "savePlan"; roleId: string } & ReadPlan)
  | { action: "deletePlan"; roleId: string; id: string; revision: number }
  | { action: "submit"; id: string; revision: number; projectRevision: number; planId?: string }
  | { action: "retry" | "cancel"; id: string; revision: number; note?: string };

export const modelKey = (m?: Model) => m ? m.provider + ":" + m.model : "";

export type Detected = Record<string, { installed?: boolean }>;
export function modelOptions(c: Caps, detected: Detected) {
  return providers.flatMap((provider) => {
    if (!providerEnabled(c, provider) || detected[provider]?.installed === false) return [];
    const cap = capOf(c, provider);
    return cap.models.filter((m) => m.trim() && !/^(auto|default)$/i.test(m.trim())).map((model) => {
      const value = { provider, model, effort: "" };
      return { value, key: modelKey(value), label: cap.label + " · " + modelDisplayName(c, provider, model) };
    });
  });
}

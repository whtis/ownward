import { realpathSync } from "node:fs";
import { cfg, DATA, log, SOURCE_ROOT } from "../util.ts";
import { getBreakerIncident } from "../heartbeat-breaker.ts";
import { isRoomsLabEnabled, labDisabledMessage } from "../labs.ts";
import { projectIdentity } from "../project-identity.ts";
import { listRoles } from "../roles.ts";
import { queueTarget } from "../today/dispatch-queue.ts";
import { providerCatalog, type ProviderCatalog } from "../provider-catalog.ts";
import { probeInstalledClis } from "../config/cli-probe.ts";
import { candidateCurrent, supportsWorkflowRelease } from "./release.ts";
import { Workflows } from "./engine.ts";
import { describe, itemView, steps, labels, WorkflowError, type Models, type Model, type Project } from "./model.ts";
import { start, poll } from "./execution.ts";
import { dismissed, publish } from "./projection.ts";

export function workflowRoot(source: string, preview: boolean) {
  // dev 是 linked worktree。预发布沿用主检出的项目身份，仅允许配置与草稿。
  return preview ? projectIdentity(source)?.root : supportsWorkflowRelease(source) ? realpathSync(source) : undefined;
}

function projects(): Project[] {
  const result: Project[] = [];
  const root = workflowRoot(SOURCE_ROOT, !!cfg.prerelease?.enabled);
  if (!root) return result;
  for (const r of listRoles()) {
    if (r.status !== "active" || r.conflict || r.type !== "project" || !r.primaryProject || !r.dirs[0]) continue;
    try {
      const target = queueTarget(r.dirs[0], r.id);
      if (target.dir !== root) continue;
      const repo = projectIdentity(target.dir);
      if (repo?.root !== target.dir || repo.scope !== target.scope) continue;
      result.push({ ...target, roleName: r.name, project: r.primaryProject });
    } catch { /* 目录未授权或角色已经变化 */ }
  }
  return result;
}

export function validateModels(models: Models | Model[], catalog: ProviderCatalog, installed = probeInstalledClis()) {
  const list = Array.isArray(models) ? models.map((m, i) => ({ title: "节点 " + (i+1), ...m }))
    : steps.map(step => ({ title: labels[step], ...models[step] }));
  for (const { title, provider, model, effort } of list) {
    const efforts = provider === "codex" ? catalog.codex.models.find(m => m.slug === model)?.efforts
      : catalog[provider].models.includes(model) ? catalog[provider].modelEfforts?.[model] ?? catalog[provider].efforts : undefined;
    if (!catalog.enabled[provider] || !installed[provider]?.installed || !efforts || (effort && !efforts.includes(effort))) {
      throw new WorkflowError(`「${title}」的 ${provider} / ${model} 或思考深度不可用，请检查模型目录和本机 CLI`);
    }
  }
}

export const workflows = new Workflows(DATA, {
  projects, start, poll, publish, dismissed,
  blocked: () => !isRoomsLabEnabled() ? labDisabledMessage("rooms") : cfg.prerelease?.enabled
    ? "预发布环境不执行工作流" : getBreakerIncident() ? "后台 AI 已暂停，请先在工作台恢复" : "",
  checkModels: async models => validateModels(models, await providerCatalog()),
  current: x => !!x.target && !!x.candidate && candidateCurrent(x.target, x.candidate),
  log: error => log("workflows: " + error),
});

export const isActiveAttempt = (id: string, roomId: string, taskId: string, commandId: string) => isRoomsLabEnabled() && !cfg.prerelease?.enabled && workflows.active(id, roomId, taskId, commandId);
export function workflowView(id: string) {
  const item = workflows.byId(id);
  return item ? itemView(item) : null;
}

export async function workflowRoute(req: Request) {
  try {
    if (!isRoomsLabEnabled()) throw new WorkflowError(labDisabledMessage("rooms"), 403);
    if (req.method === "POST") {
      const body = await req.json().catch(() => null);
      if (!body || typeof body !== "object" || Array.isArray(body)) throw new WorkflowError("无效工作流请求", 400);
      await workflows.apply(body as Record<string, unknown>);
    } else if (req.method !== "GET") throw new WorkflowError("请求方法不支持", 405);
    return Response.json(workflows.snapshot(), { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    return Response.json({ ok: false, msg: describe(e) }, { status: e instanceof WorkflowError ? e.status : 500 });
  }
}

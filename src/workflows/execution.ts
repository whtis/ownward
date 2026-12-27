import { loadTasks, startWork, type WorkTask, type WorkOptions } from "../dispatch.ts";
import { judgeCommandDetail, realCommandDeps } from "../command-report.ts";
import { SessionRepository } from "../sessions/repository.ts";
import { DATA } from "../util.ts";
import { attemptModel, describe, WorkflowError, type Attempt, type Item } from "./model.ts";
import { seats } from "./projection.ts";
import { startPreview, startPromote, releaseStatus } from "./release.ts";
import { startVerify, pollVerify } from "./verification.ts";
import { master, changeSummary, checkVersion, commitDevelopment } from "./git.ts";
import { parseResult, prompt } from "./protocol.ts";
import type { Observation } from "./engine.ts";

const uncertain = (summary: string): Observation => ({ result: { status: "unknown", summary } });
const blocked = (summary: string): Observation => ({ result: { status: "blocked", summary } });
const binding = (t: WorkTask) => ({ taskId: t.id, commandId: t.commandId, provider: t.mode.replace(/-bg$/, ""), model: t.model });

export function options(x: Item, a: Attempt, base: string): WorkOptions {
  const dev = a.op === "dev";
  return {
    ...attemptModel(x, a), ordinary: true, worktree: true, bg: true, permission: "safe",
    role: dev || a.op === "test" ? x.roleId : "none", confirmedScope: x.scope, roomId: x.roomId, roomSeat: seats[a.step],
    workflow: { id: a.id, base, ...(dev && x.target ? { resumeDir: x.target.worktreeDir, resumeBranch: x.target.branch } : {}) },
    ...(dev ? {} : { checkoutRef: base }),
  };
}

export async function start(x: Item, a: Attempt) {
  if (a.op === "verify") return startVerify(DATA, a, x.target!);
  if (a.op === "preview") {
    const previous = x.attempts.findLast(t => t.op === "preview" && t.id !== a.id && t.status === "passed");
    const previousPreview = previous?.branch && previous.sha ? { branch: previous.branch, devSha: previous.sha } : undefined;
    return startPreview(DATA, a.id, { ...x.target!, previousPreview });
  }
  if (a.op === "promote") return startPromote(DATA, a.id, x.target!, x.candidate!);
  if (x.target) await checkVersion(x.target);
  const base = x.plan ? x.base! : x.target?.devSha ?? await master(x.dir);
  const text = prompt(x, a, base, await changeSummary(x));
  try {
    return binding(await startWork(x.dir, text, options(x, a, base)));
  } catch (e) {
    // startWork 在提交 Runner 之前必定先写任务。已有任务时只通过原身份找回。
    if (!loadTasks().some(t => t.workflowAttemptId === a.id)) throw new WorkflowError(describe(e));
    throw e;
  }
}

async function modelStatus(x: Item, a: Attempt): Promise<Observation> {
  const matches = loadTasks().filter(t => t.workflowAttemptId === a.id);
  const task = matches[0];
  if (matches.length !== 1 || !task || (a.taskId && a.taskId !== task.id)) return uncertain("未能唯一找回本轮任务，不自动重派");
  const model = attemptModel(x, a);
  const session = new SessionRepository(DATA).getByTaskId(task.id);
  if (!task.commandId && task.status === "exited" && !task.uncertain && task.exitCode) return blocked("引擎未能启动，请检查 CLI 和当前模型");
  if (!session || session.workflowAttemptId !== a.id || session.cwd !== task.cwd || session.access !== "workspace"
    || session.model !== model.model || session.providerId !== model.provider || task.mode !== model.provider + "-bg"
    || task.model !== model.model || task.roomId !== x.roomId || task.roomSeat !== seats[a.step] || task.projectDir !== x.dir
    || task.roleScope !== x.scope || !task.startHead || (x.plan && task.startHead !== x.base) || (x.target && task.startHead !== x.target.devSha)) {
    return uncertain("任务、权限、模型或版本与工作流不一致，请人工核对");
  }
  const deps = await realCommandDeps(DATA), mutation = "dispatch:" + task.id;
  const command = deps.command(session.id, mutation);
  if (!command || (a.commandId && command.commandId !== a.commandId) || (task.commandId && command.commandId !== task.commandId)) {
    return uncertain("Runner 命令缺失或已变更，不自动重派");
  }
  const b = { ...binding(task), commandId: command.commandId };
  const age = Date.now() - Date.parse(a.startedAt);
  // 消息投影早于 terminal 时可能读到中途回复。只有先看到终态，才消费该命令的最终窗口。
  const terminal = deps.terminal(command.commandId);
  const report = await judgeCommandDetail(deps, task, mutation, age);
  if (report && !terminal && !command.disposition) return { binding: b };
  if (!report) return age > 3 * 3600_000 ? uncertain("超过三小时未收到结束回执") : { binding: b };
  if (report.outcome !== "done") return { binding: b, result: {
    status: report.outcome === "unknown" ? "unknown" : "blocked", summary: report.report,
  } };
  if (a.op !== "dev") await checkVersion({ repoDir: x.dir, worktreeDir: task.cwd, devSha: task.startHead, branch: "" });
  const result = parseResult(x, a, report.finalText);
  if (a.op === "dev" && result.status === "pass") Object.assign(result, await commitDevelopment(x, a, task));
  return { binding: b, result };
}

export async function poll(x: Item, a: Attempt): Promise<Observation> {
  try {
    if (a.op === "verify") return { result: await pollVerify(DATA, a, x.target!) };
    if (a.op !== "preview" && a.op !== "promote") return await modelStatus(x, a);
    if (!a.sha || a.sha !== x.target?.devSha) return uncertain("发布执行号绑定的提交不匹配");
    const r = releaseStatus(DATA, a.id, a.sha);
    if (r.status === "running") return {};
    if (a.op === "preview" && r.status === "previewed") return { result: { status: "pass", summary: r.msg, candidate: r.candidate } };
    if (a.op === "promote" && r.status === "deployed") return { result: { status: "pass", summary: r.msg } };
    if (r.stale) return { result: { status: "blocked", summary: r.msg, stale: true } };
    if (a.op === "promote" || r.status === "unknown") return uncertain(r.msg);
    return blocked(r.msg);
  } catch (e) {
    return e instanceof WorkflowError ? blocked(e.message) : uncertain(describe(e));
  }
}

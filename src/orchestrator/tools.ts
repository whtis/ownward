// Topic × Master 编排工具集（V4 Phase 3 总管操盘手模式）：
// - org-main（TIS.ME 总管）：dispatch_line / list_topics / debate_plan
// - topic-master（Topic 操盘手）：delegate_worker / verify_worker / debate_plan / report_topic
import { appendLedger, grantAgentTools, guard, MainError, newRequestId, readLedger, serial } from "../agent-mcp.ts";
import { loadAgentTools, registerAgentTool, type ToolCaller } from "../agent-tool-registry.ts";
import { dispatchTask, loadTasks, startWork, updateTask, type WorkTask } from "../dispatch.ts";
import { listRoles } from "../roles.ts";
import { SessionRepository } from "../sessions/repository.ts";
import { cfg, DATA, expandHome } from "../util.ts";
import { runDualBrainDebate, type DebateDeps } from "./debate.ts";
import {
  appendTopicWorker,
  createTopic,
  getTopic,
  loadTopics,
  recordTopicDebate,
  recordTopicVerification,
  topicByMasterTask,
  updateTopic,
  type TopicRecord,
  type TopicStatus,
} from "./topics.ts";
import { verifyWorkerTask } from "./watcher.ts";

export interface OrchestratorToolDeps {
  root: string;
  tasks: () => WorkTask[];
  roles: () => { id: string; name: string; status: string; conflict?: boolean; dirs: string[] }[];
  guard: (c: ToolCaller) => Promise<void>;
  startMaster: (input: { dir?: string; prompt: string; role?: string; engine?: "agy" | "claude" | "codex"; model?: string; effort?: string; mainRequestId: string }) => Promise<WorkTask>;
  grantMaster: (taskId: string) => Promise<void>;
  startWorker: (input: { dir: string; prompt: string; role?: string; engine?: "agy" | "claude" | "codex"; model?: string; effort?: string; mainRequestId: string; parentTaskId: string }) => Promise<WorkTask>;
  sendToTask: (taskId: string, text: string, mutationId: string) => Promise<{ queued?: boolean }>;
  postAssistantNotice: (text: string) => Promise<string | void>;
  debateDeps?: DebateDeps;
}

const realDeps = (): OrchestratorToolDeps => ({
  root: DATA,
  tasks: loadTasks,
  roles: () => listRoles(),
  guard,
  startMaster: async (input) => {
    return await dispatchTask({
      dir: input.dir,
      prompt: input.prompt,
      role: input.role || "none",
      ...(input.engine ? { provider: input.engine } : {}),
      ...(input.model ? { model: input.model } : {}),
      ...(input.effort ? { effort: input.effort } : {}),
      mainRequestId: input.mainRequestId,
      modelInput: true,
      ordinary: true,
    });
  },
  grantMaster: async (taskId) => {
    await loadAgentTools();
    const session = new SessionRepository(DATA).getByTaskId(taskId);
    if (session) grantAgentTools(session.id, DATA, false, { kind: "topic-master" });
  },
  startWorker: async (input) => {
    return await startWork(input.dir, input.prompt, {
      bg: true,
      role: input.role || "none",
      ...(input.engine ? { provider: input.engine } : {}),
      ...(input.model ? { model: input.model } : {}),
      ...(input.effort ? { effort: input.effort } : {}),
      mainRequestId: input.mainRequestId,
      modelInput: true,
      delegation: {
        parentTaskId: input.parentTaskId,
        rootTaskId: input.parentTaskId,
        depth: 1,
        purpose: "work",
      },
    });
  },
  sendToTask: async (taskId, text, mutationId) => {
    const { createSessionService } = await import("../session-service.ts");
    return await createSessionService(taskId, cfg.architecture?.allowedRoots ?? []).send(taskId, {
      text,
      images: [],
      solo: true,
      clientMutationId: mutationId,
    });
  },
  postAssistantNotice: async (text) => {
    const { appendAssistantNotice } = await import("../assistant.ts");
    return appendAssistantNotice(text, DATA).id;
  },
});

let testDeps: OrchestratorToolDeps | null = null;
export function useOrchestratorDepsForTest(deps: OrchestratorToolDeps | null): void {
  testDeps = deps;
}
const activeDeps = () => testDeps ?? realDeps();

const optStr = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);

function buildMasterEnvelope(topicTitle: string, goal: string): string {
  return [
    `<ownward-topic-master title=${JSON.stringify(topicTitle)}>`,
    "你是该专题（Topic）的操盘手（Master）。职责：",
    "1. 拆解目标：小步改动可直接完成，多模块/跨仓库子任务调用 delegate_worker 派给具体角色或目录执行（最大深度仅限 Master -> Worker 一层，Worker 完成后系统会自动唤醒你并附带 Watcher 客观核验结果）。",
    "2. 关键方案分歧可调用 debate_plan 做内联双脑论证。",
    "3. 验收把关：收到子任务回报或自己改完后，可调用 verify_worker 核验客观 Git/退出码证据；全部达标后必须调用 report_topic(status='done', summary='...') 向总管与用户结案；遇需人工拍板的卡点调 report_topic(status='blocked', summary='...')。",
    `</ownward-topic-master>`,
    "",
    goal,
  ].join("\n");
}

export async function dispatchLineTool(c: ToolCaller, args: Record<string, unknown>, deps = activeDeps()): Promise<unknown> {
  if (c.kind !== "org-main" || c.mainTask.kind !== "org-main") throw new MainError("dispatch_line 只给总管主会话使用");
  await deps.guard(c);

  const existingTopicId = optStr(args.topic_id);
  const goal = optStr(args.goal);
  if (!goal) throw new MainError("goal 不能为空");

  if (existingTopicId) {
    const topic = getTopic(existingTopicId, deps.root);
    if (!topic) throw new MainError(`找不到 Topic「${existingTopicId}」，请先调 list_topics`);
    updateTopic(topic.id, { status: "open" }, deps.root);
    const reqId = newRequestId();
    appendLedger({ ev: "requested", id: reqId, roleId: topic.masterRoleId || "none", mainTaskId: c.mainTask.id, kind: "continue", text: goal, taskId: topic.masterTaskId, mutationId: `topic:${reqId}`, at: new Date().toISOString() }, deps.root);
    await deps.grantMaster(topic.masterTaskId);
    const sent = await deps.sendToTask(topic.masterTaskId, goal, `topic:${reqId}`);
    return {
      topic_id: topic.id,
      master_task_id: topic.masterTaskId,
      resumed: true,
      queued: !!sent?.queued,
      note: "已向该专题 Master 追加指令；阶段进展与结案会自动汇总回主对话。",
    };
  }

  const title = optStr(args.title) || goal.split("\n")[0]!.slice(0, 60);
  const roleArg = optStr(args.master_role);
  let resolvedDir = optStr(args.dir);
  let roleId: string | undefined;

  if (roleArg && roleArg !== "none") {
    const role = deps.roles().find((r) => r.id === roleArg && r.status === "active" && !r.conflict);
    if (!role) throw new MainError(`角色「${roleArg}」不在岗或不可用，请先调 list_roles 或传 master_role="none" 配合 dir`);
    roleId = role.id;
    resolvedDir = resolvedDir || role.dirs[0];
  }
  if (!resolvedDir) {
    const roots = Array.isArray(cfg.architecture?.allowedRoots) ? cfg.architecture.allowedRoots : [];
    resolvedDir = optStr(cfg.dispatch?.defaults?.dir) || optStr(roots[0]);
  }
  if (!resolvedDir) throw new MainError("未指定可执行目录：请传入 dir 或在设置中配置默认工作目录");
  resolvedDir = expandHome(resolvedDir);

  return await serial(`\0topic:${title}`, async () => {
    const reqId = newRequestId();
    appendLedger({ ev: "requested", id: reqId, roleId: roleId || "none", mainTaskId: c.mainTask.id, kind: "start", text: goal, at: new Date().toISOString() }, deps.root);
    const masterTask = await deps.startMaster({
      dir: resolvedDir,
      prompt: buildMasterEnvelope(title, goal),
      role: roleId || "none",
      engine: optStr(args.engine) as any,
      model: optStr(args.model),
      effort: optStr(args.effort),
      mainRequestId: reqId,
    });
    appendLedger({ ev: "task", id: reqId, taskId: masterTask.id, mutationId: `dispatch:${masterTask.id}`, at: new Date().toISOString() }, deps.root);
    await deps.grantMaster(masterTask.id);
    const topic = createTopic({
      title,
      goal,
      masterTaskId: masterTask.id,
      ...(roleId ? { masterRoleId: roleId } : {}),
      dir: resolvedDir!,
    }, deps.root);
    return {
      topic_id: topic.id,
      master_task_id: masterTask.id,
      master_role: roleId || "none",
      dir: resolvedDir,
      note: "已开启独立专题并指派 Master 操盘手；子任务核验与收口会自动推进，无需轮询。",
    };
  });
}

export async function listTopicsTool(c: ToolCaller, args: Record<string, unknown>, deps = activeDeps()): Promise<unknown> {
  if (c.kind !== "org-main") throw new MainError("list_topics 只给总管主会话使用");
  const statusFilter = optStr(args.status);
  const all = loadTopics(deps.root)
    .filter((t) => !statusFilter || t.status === statusFilter)
    .slice(-20)
    .reverse();
  return {
    topics: all.map((t) => ({
      topic_id: t.id,
      title: t.title,
      status: t.status,
      master_task_id: t.masterTaskId,
      master_role: t.masterRoleId || "none",
      worker_count: t.workerTaskIds.length,
      worker_task_ids: t.workerTaskIds,
      verifications: t.verifications.map((v) => ({ task_id: v.taskId, passed: v.passed, commits_ahead: v.commitsAhead, git_clean: v.gitClean })),
      debates: t.debates.length,
      summary: t.summary || "",
      updated_at: t.updatedAt,
    })),
  };
}

export async function delegateWorkerTool(c: ToolCaller, args: Record<string, unknown>, deps = activeDeps()): Promise<unknown> {
  if (c.kind !== "topic-master") throw new MainError("delegate_worker 仅限 Topic Master 会话调用（Worker 不可继续向下层层转包，严格限制 2 层深度）");
  await deps.guard(c);
  const topic = topicByMasterTask(c.mainTask.id, deps.root);
  if (!topic) throw new MainError("当前会话未绑定有效 Topic");

  const instruction = optStr(args.instruction);
  const requestKey = optStr(args.request_key);
  if (!instruction || instruction.length > 16_000) throw new MainError("instruction 应为 1–16000 字");
  if (!requestKey || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(requestKey)) throw new MainError("request_key 必须是 1–80 位字母数字标识");

  const roleArg = optStr(args.role);
  let targetDir = optStr(args.dir) ? expandHome(optStr(args.dir)!) : topic.dir;
  let roleId = "none";
  if (roleArg && roleArg !== "none") {
    const role = deps.roles().find((r) => r.id === roleArg && r.status === "active" && !r.conflict);
    if (!role) throw new MainError(`目标角色「${roleArg}」不在岗或不可用`);
    roleId = role.id;
    if (!optStr(args.dir) && role.dirs[0]) targetDir = expandHome(role.dirs[0]);
  }

  return await serial(`\0topic-worker:${topic.id}`, async () => {
    const reqId = `twk-${topic.id}-${requestKey}`.slice(0, 64);
    const prior = readLedger(deps.root).find((r) => r.id === reqId);
    if (prior) {
      return {
        request_id: reqId,
        worker_task_id: prior.taskId ?? null,
        deduped: true,
        outcome: prior.outcome ?? "pending",
        note: "该 request_key 已登记派发；Worker 结束后会自动唤醒本 Master 并附带 Watcher 核验结果。",
      };
    }

    appendLedger({ ev: "requested", id: reqId, roleId, mainTaskId: c.mainTask.id, kind: "start", text: instruction, at: new Date().toISOString() }, deps.root);
    const worker = await deps.startWorker({
      dir: targetDir,
      prompt: instruction,
      role: roleId,
      engine: optStr(args.engine) as any,
      model: optStr(args.model),
      effort: optStr(args.effort),
      mainRequestId: reqId,
      parentTaskId: c.mainTask.id,
    });
    appendLedger({ ev: "task", id: reqId, taskId: worker.id, mutationId: `dispatch:${worker.id}`, at: new Date().toISOString() }, deps.root);
    appendTopicWorker(topic.id, worker.id, deps.root);
    updateTopic(topic.id, { status: "verifying" }, deps.root);
    return {
      topic_id: topic.id,
      request_id: reqId,
      worker_task_id: worker.id,
      role: roleId,
      dir: targetDir,
      note: "子任务已派出；请结束本轮等待，Worker 完成后系统将自动执行 Watcher 核验并唤醒你。",
    };
  });
}

export async function verifyWorkerTool(c: ToolCaller, args: Record<string, unknown>, deps = activeDeps()): Promise<unknown> {
  if (c.kind !== "topic-master" && c.kind !== "org-main") throw new MainError("无权调用 verify_worker");
  const taskId = optStr(args.task_id) || c.mainTask.id;
  const target = deps.tasks().find((t) => t.id === taskId);
  if (!target) throw new MainError(`找不到任务「${taskId}」`);
  const receipt = await verifyWorkerTask(target);
  const topic = c.kind === "topic-master" ? topicByMasterTask(c.mainTask.id, deps.root) : undefined;
  if (topic) recordTopicVerification(topic.id, receipt, deps.root);
  return receipt;
}

export async function debatePlanTool(c: ToolCaller, args: Record<string, unknown>, deps = activeDeps()): Promise<unknown> {
  if (c.kind !== "org-main" && c.kind !== "topic-master") throw new MainError("debate_plan 仅限总管或 Topic Master 调用");
  const question = optStr(args.question);
  const proposal = optStr(args.proposal);
  if (!question || !proposal) throw new MainError("question 与 proposal 不能为空");
  const { summary, cardMarkdown } = await runDualBrainDebate({
    question,
    proposal,
    context: optStr(args.context),
    criticEngine: optStr(args.critic_engine) as any,
  }, deps.debateDeps);

  const topic: TopicRecord | undefined = optStr(args.topic_id)
    ? getTopic(optStr(args.topic_id)!, deps.root)
    : (c.kind === "topic-master" ? topicByMasterTask(c.mainTask.id, deps.root) : undefined);
  if (topic) recordTopicDebate(topic.id, summary, deps.root);
  if (args.post_card !== false) {
    await deps.postAssistantNotice(cardMarkdown);
  }
  return { debate_id: summary.id, verdict: summary.verdict, summary, card_markdown: cardMarkdown };
}

export async function reportTopicTool(c: ToolCaller, args: Record<string, unknown>, deps = activeDeps()): Promise<unknown> {
  if (c.kind !== "topic-master") throw new MainError("report_topic 仅限 Topic Master 调用");
  const topic = topicByMasterTask(c.mainTask.id, deps.root);
  if (!topic) throw new MainError("当前会话未绑定有效 Topic");
  const status = optStr(args.status) as TopicStatus | undefined;
  if (status !== "done" && status !== "blocked" && status !== "open") {
    throw new MainError("status 只能是 done / blocked / open");
  }
  const summary = optStr(args.summary);
  if (!summary) throw new MainError("summary 不能为空");

  if (status === "done") {
    // 结案前自动核验 Master 自身工作区，若子任务有冲突标记也拒绝草率报 done
    const selfReceipt = await verifyWorkerTask({ ...c.mainTask, status: "exited", exitCode: 0 });
    if (selfReceipt.conflictFiles.length > 0) {
      throw new MainError(`检测到未解决的 Git 冲突文件（${selfReceipt.conflictFiles.join(", ")}），请修复后再报 done`);
    }
    const updated = getTopic(topic.id, deps.root) ?? topic;
    const failedChild = updated.verifications.find((v) => v.conflictFiles.length > 0 || (v.exitCode !== null && v.exitCode !== 0));
    if (failedChild && args.force !== true) {
      throw new MainError(`子任务 [${failedChild.taskId}] 客观核验未通过（${failedChild.notes.join("；")}），请修复或核实后再结案`);
    }
  }

  updateTopic(topic.id, { status, summary }, deps.root);
  const badge = status === "done" ? "✅ 专题结案" : status === "blocked" ? "⚠️ 专题需拍板" : "🔄 专题进展";
  const notice = `### ${badge} · ${topic.title} (\`${topic.id}\`)\n${summary}`;
  const threadId = await deps.postAssistantNotice(notice) || undefined;
  if (deps.root === DATA && process.env.NODE_ENV !== "test") {
    void import("../notify.ts").then((m) => m.notify(`${badge} · ${topic.title}\n${summary.slice(0, 200)}`, {
      source: "assistant",
      level: status === "blocked" ? "act" : "fyi",
      key: `topic-report:${topic.id}:${status}`,
      taskId: c.mainTask.id,
      ...(threadId ? { threadId, route: `/?tab=work&item=${encodeURIComponent(`as:${threadId}`)}` } : { route: `/?tab=work&item=${encodeURIComponent(c.mainTask.id)}` }),
    })).catch(() => {});
  }
  if (status === "done") {
    updateTask(c.mainTask.id, { title: `[已结案] ${topic.title}`.slice(0, 60) });
  }
  return { topic_id: topic.id, status, delivered: true };
}

// ---- 注册 MCP 工具 ----
registerAgentTool({
  name: "dispatch_line",
  kinds: ["org-main"],
  inputSchema: {
    type: "object",
    properties: {
      title: { type: "string", description: "专题简短标题（60字内）" },
      goal: { type: "string", description: "专题目标、验收标准与约束说明" },
      master_role: { type: "string", description: "操盘手角色 id（list_roles 的 id；无角色开箱直跑传 'none'）" },
      dir: { type: "string", description: "工作目录绝对路径（master_role='none' 或跨目录专题时指定）" },
      topic_id: { type: "string", description: "已有专题 id（tp-...）：传入则唤醒原专题 Master 追加指令，不新建会话" },
      engine: { type: "string", enum: ["agy", "claude", "codex"], description: "可选：单次显式指定 Master 引擎" },
      model: { type: "string", description: "可选：单次显式指定 Master 模型" },
      effort: { type: "string", description: "可选：单次显式指定思考深度" },
    },
    required: ["goal"],
    additionalProperties: false,
  },
  description: "开启或续推一条独立专题线（Topic × Master 总管操盘手模式）：为复杂/多步需求指派专属 Master 会话负责拆解、派发 Worker、Watcher 客观核验与收口汇报。支持无角色（master_role='none' + dir）开箱即跑。",
  handler: (c, a) => dispatchLineTool(c, a),
});

registerAgentTool({
  name: "list_topics",
  kinds: ["org-main"],
  annotations: { readOnlyHint: true },
  inputSchema: {
    type: "object",
    properties: {
      status: { type: "string", enum: ["open", "verifying", "blocked", "done"], description: "按状态筛选，不填返回最近 20 条" },
    },
    additionalProperties: false,
  },
  description: "查看活跃与近期专题（Topic × Master）：包含专题状态、Master 任务、子 Worker 列表、Watcher 核验结果与最终总结。",
  handler: (c, a) => listTopicsTool(c, a),
});

registerAgentTool({
  name: "delegate_worker",
  kinds: ["topic-master"],
  inputSchema: {
    type: "object",
    properties: {
      instruction: { type: "string", description: "给 Worker 的明确执行指令与验收标准" },
      request_key: { type: "string", description: "本专题内幂等标识（1-80位字母数字）" },
      role: { type: "string", description: "可选：角色 id，或 'none' 直接按目录执行" },
      dir: { type: "string", description: "可选：子任务目录（默认继承专题目录或角色主目录）" },
      engine: { type: "string", enum: ["agy", "claude", "codex"], description: "可选：指定该 Worker 的引擎" },
      model: { type: "string", description: "可选：指定该 Worker 的模型" },
      effort: { type: "string", description: "可选：指定思考深度" },
    },
    required: ["instruction", "request_key"],
    additionalProperties: false,
  },
  description: "Topic Master 向下委派一线 Worker 子任务（严格限制 Master -> Worker 一层深度）。派发后立即返回，Worker 结束时系统自动运行 Watcher 客观核验并唤醒本 Master。",
  handler: (c, a) => delegateWorkerTool(c, a),
});

registerAgentTool({
  name: "verify_worker",
  kinds: ["org-main", "topic-master"],
  annotations: { readOnlyHint: true },
  inputSchema: {
    type: "object",
    properties: {
      task_id: { type: "string", description: "要核验的 Worker 任务 id（不填则核验当前 Master 工作区）" },
    },
    additionalProperties: false,
  },
  description: "运行 Watcher 只读客观核验：检查任务终态退出码、不确定标记、Git 提交推进数、未提交脏改动与未解决冲突标记。",
  handler: (c, a) => verifyWorkerTool(c, a),
});

registerAgentTool({
  name: "debate_plan",
  kinds: ["org-main", "topic-master"],
  inputSchema: {
    type: "object",
    properties: {
      question: { type: "string", description: "需要双脑论证的核心架构/方案决策问题" },
      proposal: { type: "string", description: "当前拟定的方案草稿" },
      context: { type: "string", description: "可选背景约束" },
      critic_engine: { type: "string", enum: ["claude", "codex"], description: "可选：指定独立反方审视引擎" },
      topic_id: { type: "string", description: "可选：关联的专题 id" },
      post_card: { type: "boolean", description: "是否将内联双脑论证摘要卡直接投递到主对话流（默认 true）" },
    },
    required: ["question", "proposal"],
    additionalProperties: false,
  },
  description: "内联双脑方案论证（Proposer vs Critic）：引入独立审视视角对关键方案做 1 轮有界质询，输出风险、收敛建议并以内联卡片展示给用户。",
  handler: (c, a) => debatePlanTool(c, a),
});

registerAgentTool({
  name: "report_topic",
  kinds: ["topic-master"],
  inputSchema: {
    type: "object",
    properties: {
      status: { type: "string", enum: ["done", "blocked", "open"], description: "done=验收通过结案；blocked=需用户拍板；open=阶段同步" },
      summary: { type: "string", description: "向总管与用户汇报的精炼结论（含变更摘要与验证结果）" },
      force: { type: "boolean", description: "确认子任务异常已知且无需阻断结案时设为 true" },
    },
    required: ["status", "summary"],
    additionalProperties: false,
  },
  description: "Topic Master 向总管与用户提交专题阶段进展、阻塞拍板或最终验收结案报告。",
  handler: (c, a) => reportTopicTool(c, a),
});

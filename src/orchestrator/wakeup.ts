// 事件驱动自动唤醒器 deliverPending（V4 Phase 3）：
// 当子 Worker 在请求台账进入 reported 终态时，若其上游是 Topic Master 会话，
// 自动执行 Watcher 客观核验并将回报 + 核验回执投递给 Master（空闲立即唤醒，忙时入 SessionInputQueueStore 排队），
// 彻底终结 V3 子任务做完后父会话“睡死等人工催”的断点。
import { appendLedger, type MainRequest } from "../agent-mcp.ts";
import { loadTasks, type WorkTask } from "../dispatch.ts";
import type { SessionInput, SessionMutationResult } from "../kernel/sessions/contracts.ts";
import { cfg, DATA, log } from "../util.ts";
import { recordTopicVerification, topicByMasterTask, type VerificationReceipt } from "./topics.ts";
import { verifyWorkerTask } from "./watcher.ts";

export interface WakeupDeps {
  root?: string;
  tasks?: () => WorkTask[];
  verify?: (task: WorkTask) => Promise<VerificationReceipt>;
  send?: (masterTaskId: string, input: SessionInput) => Promise<SessionMutationResult>;
}

export function buildWorkerWakeupEnvelope(req: MainRequest, receipt: VerificationReceipt | null): string {
  const verifyLines = receipt ? [
    `客观核验（Watcher）：${receipt.passed ? "通过" : "未通过"}`,
    `- Git 干净：${receipt.gitClean ? "是" : "否"} · 新增提交：${receipt.commitsAhead} · 变更文件：${receipt.changedFiles}`,
    ...(receipt.notes.length ? [`- 核验备注：${receipt.notes.join("；")}`] : []),
  ] : ["客观核验：未找到子任务工作区"];

  return [
    `<ownward-worker-wakeup request_id="${req.id}" worker_task_id="${req.taskId || ""}" role="${req.roleId}" outcome="${req.outcome || "done"}">`,
    `你委派给「${req.roleId || "worker"}」的子任务 [${req.taskId || "?"}] 已返回结果（outcome=${req.outcome}）：`,
    "",
    req.report || "（无文字摘要）",
    "",
    ...verifyLines,
    "",
    "请结合上述客观核验判断：若该 Topic 目标已全部达成且核验通过，调 report_topic 收口汇报给总管与用户；若仍缺步骤或核验未过，继续委派修复或将阻塞点通过 report_topic(status='blocked') 上报。",
    `</ownward-worker-wakeup>`,
  ].join("\n");
}

export async function deliverPendingWakeups(
  newlyReported: readonly MainRequest[],
  deps: WakeupDeps = {},
): Promise<number> {
  if (!newlyReported.length) return 0;
  const root = deps.root ?? DATA;
  const tasks = (deps.tasks ?? loadTasks)();
  const verify = deps.verify ?? ((t: WorkTask) => verifyWorkerTask(t));
  const send = deps.send ?? (async (masterTaskId: string, input: SessionInput) => {
    const { createSessionService } = await import("../session-service.ts");
    return createSessionService(masterTaskId, cfg.architecture?.allowedRoots ?? []).send(masterTaskId, input);
  });

  let woken = 0;
  for (const req of newlyReported) {
    if (!req.outcome || req.read) continue;
    const topic = topicByMasterTask(req.mainTaskId, root);
    if (!topic || topic.status === "done") continue;

    const worker = req.taskId ? tasks.find((t) => t.id === req.taskId) : undefined;
    let receipt: VerificationReceipt | null = null;
    if (worker) {
      try {
        receipt = await verify(worker);
        recordTopicVerification(topic.id, receipt, root);
      } catch (e) {
        log(`wakeup watcher [${worker.id}] failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    }

    const text = buildWorkerWakeupEnvelope(req, receipt);
    try {
      await send(req.mainTaskId, {
        text,
        images: [],
        solo: true,
        clientMutationId: `wakeup:${req.id}`,
      });
      appendLedger({ ev: "read", ids: [req.id], at: new Date().toISOString() }, root);
      woken++;
    } catch (e) {
      log(`wakeup send to master [${req.mainTaskId}] deferred: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return woken;
}

// 会话内交付/拍板回执的持久化与投影（纯展示层记录，绝不进入 Runner journal 或模型上下文）。
//
// 职责：
// 1. 持久化 data/kernel/session-receipts.jsonl（append-only 按 id 折叠，不随 7 天压实或 200 条交付作业轮转丢失，
//    也不受 /compact、刷新、重进或跨引擎接力影响）；
// 2. 解析 scripts/stage.sh 与延迟 promote 日志，实时提炼运行阶段（含「等待生产 Runner 空闲升级生产」）及终态证据
//    （目标分支、合入 SHA、是否推送与上线生产、预发布地址、PR 链接、失败阶段与简明错误摘要）；
// 3. 兼容投影历史已有 decisions.jsonl（人工 signoff）与 rooms/delivery-jobs.json，自动配对去重，
//    按真实操作时间戳（actedAt）稳定并入 /api/dev/messages 的展示流。
import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, statSync } from "fs";
import { join } from "path";
import type { Decision, DecisionVia } from "./kernel/approval/decision.ts";
import { decisionStore } from "./kernel/approval/store.ts";
import type { NoticeSource } from "./kernel/approval/notices.ts";
import type { DevMsg } from "./kernel/sessions/types.ts";
import type { DeliveryActionKind, DeliveryJob } from "./rooms/types.ts";
import { DATA, log } from "./util.ts";

export type SessionReceiptKind = "delivery" | "signoff";

export type SessionReceiptStatus =
  | "running"
  | "waiting_idle"
  | "shipped"
  | "staged"
  | "pr_opened"
  | "pushed"
  | "skipped"
  | "shelved"
  | "decided"
  | "failed";

export interface SessionReceipt {
  id: string;
  kind: SessionReceiptKind;
  taskId: string;
  sessionId?: string;
  decisionId?: string;
  actionId?: string;
  jobId?: string;
  title: string;
  choiceLabel: string;
  actedAt: string;
  via?: NoticeSource | DecisionVia;
  reason?: string;
  action?: DeliveryActionKind | "skip";
  status: SessionReceiptStatus;
  phase?: string;
  updatedAt?: string;
  endedAt?: string;
  branch?: string;
  targetBranch?: string;
  commitSha?: string;
  pushed?: boolean;
  deployed?: boolean;
  previewUrl?: string;
  prUrl?: string;
  failureStage?: string;
  errorSummary?: string;
  summary?: string;
}

export interface DeliveryLogDetails {
  latestStage?: string;
  waitingIdle?: boolean;
  activeRuns?: number;
  deferredPromote?: boolean;
  deferredInstallLog?: string;
  deferredState?: "waiting" | "succeeded" | "failed";
  targetBranch?: string;
  commitSha?: string;
  pushed?: boolean;
  deployed?: boolean;
  previewUrl?: string;
  failureStage?: string;
  errorSummary?: string;
}

const ANSI_RE = /\x1b\[[0-9;]*[a-zA-Z]/g;
const MAX_LOG_READ_BYTES = 128 * 1024;
const MAX_ERROR_SUMMARY_CHARS = 220;
const PAIR_WINDOW_MS = 30_000;
const VALID_STATUSES: ReadonlySet<string> = new Set<SessionReceiptStatus>([
  "running", "waiting_idle", "shipped", "staged", "pr_opened", "pushed", "skipped", "shelved", "decided", "failed",
]);

export function deliveryActionLabel(action: DeliveryActionKind | "skip"): string {
  switch (action) {
    case "stage-ship": return "预发布并上线";
    case "stage": return "仅放预发布";
    case "pr": return "提交并开 PR";
    case "push": return "仅推送分支";
    case "skip": return "暂不发布";
  }
}

export function deliveryKindFromOption(option: string | undefined): DeliveryActionKind | "skip" | null {
  if (option === "预发布并上线") return "stage-ship";
  if (option === "仅放预发布") return "stage";
  if (option === "提交并开 PR" || option === "更新已有 PR" || option === "确认已有 PR") return "pr";
  if (option === "仅推送分支") return "push";
  if (option === "暂不发布") return "skip";
  return null;
}

function readTailText(path: string | undefined, maxBytes = MAX_LOG_READ_BYTES): string {
  if (!path || !existsSync(path)) return "";
  try {
    const size = statSync(path).size;
    if (size <= 0) return "";
    const readLen = Math.min(size, maxBytes);
    const buf = Buffer.alloc(readLen);
    const fd = openSync(path, "r");
    try { readSync(fd, buf, 0, readLen, size - readLen); } finally { closeSync(fd); }
    return buf.toString("utf8").replace(ANSI_RE, "").replace(/\r/g, "\n");
  } catch {
    return "";
  }
}

function clipError(s: string): string {
  const cleaned = s.replace(/\s+/g, " ").trim();
  if (!cleaned) return "";
  return cleaned.length > MAX_ERROR_SUMMARY_CHARS ? `${cleaned.slice(0, MAX_ERROR_SUMMARY_CHARS - 1)}…` : cleaned;
}

/** 从 git log --oneline 文本首行提取短 SHA。 */
export function extractShaFromRecentLog(recentLog: string | undefined): string | undefined {
  if (!recentLog) return undefined;
  const first = recentLog.split("\n").map((l) => l.trim()).find(Boolean);
  if (!first) return undefined;
  const m = /^([0-9a-f]{7,40})\b/i.exec(first);
  return m?.[1]?.slice(0, 8);
}

/** 从文本中提取首个 https PR 链接。 */
export function extractPrUrl(text: string | undefined): string | undefined {
  if (!text) return undefined;
  const m = /(https:\/\/[^\s)\]>]+(?:\/pull\/\d+|\/merge_requests\/\d+))/i.exec(text)
    ?? /(https:\/\/[^\s)\]>]+)/i.exec(text);
  return m?.[1];
}

/** 解析 scripts/stage.sh 与延迟 promote 日志，提炼运行阶段与可判定终态信息。 */
export function inspectDeliveryLog(
  logPath: string | undefined,
  opts: { action: DeliveryActionKind; status: "running" | "succeeded" | "failed"; branch?: string; url?: string; summary?: string },
): DeliveryLogDetails {
  const raw = readTailText(logPath);
  const details: DeliveryLogDetails = {};
  if (raw) {
    const lines = raw.split("\n").map((l) => l.trim()).filter(Boolean);
    let latestStage = "";
    let waitingIdle = false;
    let activeRuns: number | undefined;
    let seenRunnerIdle = false;
    let seenProdInstallStage = false;
    let seenQueueWait = false;
    let devSha = "";
    let masterSha = "";
    let prodSha = "";
    let pushed: boolean | undefined;
    let deployed: boolean | undefined;
    let previewUrl = "";
    let deferredPromote = false;
    let deferredInstallLog = "";
    let lastCrossErr = "";
    let lastFallbackErr = "";

    for (const line of lines) {
      const stageMatch = /^==\s+(.+)$/.exec(line);
      if (stageMatch) {
        latestStage = stageMatch[1]!.trim();
        if (/等生产 Runner 空闲/.test(latestStage)) {
          waitingIdle = true;
        }
        if (/生产发布/.test(latestStage)) {
          seenProdInstallStage = true;
          waitingIdle = false;
        }
        continue;
      }

      if (/另一轮预发布正在执行.*自动排队等待/.test(line) || /发布列车持续排队等待/.test(line)) {
        seenQueueWait = true;
        if (!latestStage) latestStage = "排队等待预发布锁";
      }

      const trainQueueMatch = /已加入发布列车队列（第\s*(\d+)\s*位/.exec(line);
      if (trainQueueMatch && !latestStage) {
        seenQueueWait = true;
        latestStage = `发布列车排队中（第 ${trainQueueMatch[1]} 位）`;
      } else if (/已进入发布列车（第\s*1\s*位/.test(line) && !latestStage) {
        latestStage = "发布列车准备发车";
      }

      if (/自动二分拆分定位故障分支/.test(line)) {
        latestStage = "合车二分排查故障分支";
      }

      if (/生产 Runner 无需重启/.test(line) || /免等空闲直接热切/.test(line)) {
        seenRunnerIdle = true;
        waitingIdle = false;
      }

      const activeMatch = /生产还有\s+(\d+)\s+个轮次在跑/.exec(line);
      if (activeMatch) {
        waitingIdle = true;
        activeRuns = Number(activeMatch[1]);
      }

      if (/生产 Runner 空闲/.test(line) && line.includes("✅")) {
        seenRunnerIdle = true;
        waitingIdle = false;
      }

      if (/已移交独立 launchd 任务\s+ai\.ownward\.staging\.promote/.test(line)) {
        deferredPromote = true;
        waitingIdle = true;
      }

      const deferredLogMatch = /升级日志：(.+)$/.exec(line);
      if (deferredLogMatch && deferredPromote) {
        deferredInstallLog = deferredLogMatch[1]!.trim();
      }

      const devMatch = /dev\s+@\s+([0-9a-f]{7,40})\b/i.exec(line);
      if (devMatch) devSha = devMatch[1]!.slice(0, 8);

      const passMatch = /预发布验证全绿：([0-9a-f]{7,40})\b/i.exec(line);
      if (passMatch) devSha = passMatch[1]!.slice(0, 8);

      const masterMatch = /master\s+@\s+([0-9a-f]{7,40})\b/i.exec(line);
      if (masterMatch) masterSha = masterMatch[1]!.slice(0, 8);

      const prodMatch = /生产已发布：([0-9a-f]{7,40})\b/i.exec(line);
      if (prodMatch) {
        prodSha = prodMatch[1]!.slice(0, 8);
        deployed = true;
      }

      if (/已推送\s+origin\/master/.test(line)) pushed = true;
      else if (/未配置\s+origin\s+远端，跳过\s+git\s+push/.test(line)) pushed = false;

      if (/^INSTALL_EXIT\s+0$/.test(line)) deployed = true;
      else if (/^INSTALL_EXIT\s+[1-9]\d*$/.test(line)) deployed = false;

      const previewMatch = /预览地址：(https?:\/\/[^\s（(]+)/.exec(line);
      if (previewMatch) previewUrl = previewMatch[1]!.trim();

      const crossIdx = line.indexOf("❌");
      if (crossIdx >= 0) {
        const msg = line.slice(crossIdx + "❌".length).trim();
        if (msg) lastCrossErr = msg;
      } else if (/\b(?:CONFLICT|fatal:|ERROR:|Terminated:|INSTALL_EXIT\s+[1-9])/i.test(line)) {
        lastFallbackErr = line;
      }
    }

    if (deferredPromote && deferredInstallLog) {
      const defRaw = readTailText(deferredInstallLog, 64 * 1024);
      if (defRaw) {
        if (/^INSTALL_EXIT\s+0$/m.test(defRaw)) {
          details.deferredState = "succeeded";
          deployed = true;
          waitingIdle = false;
        } else if (/^INSTALL_EXIT\s+[1-9]\d*$/m.test(defRaw)) {
          details.deferredState = "failed";
          deployed = false;
          waitingIdle = false;
          const defLines = defRaw.split("\n").map((l) => l.trim()).filter(Boolean);
          const defErr = [...defLines].reverse().find((l) => l.includes("❌") || /INSTALL_EXIT\s+[1-9]|ERROR:|fatal:/i.test(l));
          if (defErr && !lastCrossErr) lastCrossErr = defErr.replace(/^.*❌\s*/, "");
        } else {
          details.deferredState = "waiting";
          deployed = false;
          waitingIdle = true;
        }
      } else {
        details.deferredState = "waiting";
        deployed = false;
        waitingIdle = true;
      }
    }

    if (latestStage) details.latestStage = latestStage;
    else if (seenQueueWait) details.latestStage = "排队等待预发布锁";
    if (waitingIdle && !seenRunnerIdle && !seenProdInstallStage && details.deferredState !== "succeeded" && details.deferredState !== "failed") {
      details.waitingIdle = true;
      if (activeRuns !== undefined) details.activeRuns = activeRuns;
    }
    if (deferredPromote) {
      details.deferredPromote = true;
      if (deferredInstallLog) details.deferredInstallLog = deferredInstallLog;
    }

    if (opts.action === "stage-ship") {
      if (masterSha || prodSha || opts.status === "succeeded") details.targetBranch = "master";
      const sha = prodSha || masterSha || devSha;
      if (sha) details.commitSha = sha;
      if (pushed !== undefined) details.pushed = pushed;
      if (deployed !== undefined) details.deployed = deployed;
      else if (opts.status === "succeeded" && !deferredPromote) details.deployed = true;
      else if (opts.status === "failed") details.deployed = false;
    } else if (opts.action === "stage") {
      if (devSha || opts.status === "succeeded") details.targetBranch = "dev";
      if (devSha) details.commitSha = devSha;
      if (previewUrl) details.previewUrl = previewUrl;
      else if (opts.status === "succeeded") details.previewUrl = "http://127.0.0.1:4519";
      details.deployed = false;
    }

    if (opts.status === "failed" || details.deferredState === "failed") {
      details.failureStage = details.deferredState === "failed"
        ? "延迟升级生产（install.sh）"
        : (details.latestStage || (seenQueueWait ? "排队等待预发布锁" : undefined));
      const errText = lastCrossErr || lastFallbackErr;
      if (errText) details.errorSummary = clipError(errText);
      // 特殊情况：等待生产 Runner 超时时，代码已合入并推送但未重启生产
      if (errText && /代码已合入并\s*push/i.test(errText)) {
        if (!details.targetBranch) details.targetBranch = "master";
        details.pushed = true;
        details.deployed = false;
      }
    }
  }

  // 无日志或非 stage 动作的兜底提取
  if (opts.action === "pr") {
    const prUrl = opts.url || extractPrUrl(opts.summary);
    if (prUrl) details.previewUrl = undefined;
    if (opts.status === "succeeded") details.pushed = true;
    if (opts.status === "failed") {
      details.failureStage = "提交并开 PR";
      if (!details.errorSummary && opts.summary) details.errorSummary = clipError(opts.summary);
    }
  } else if (opts.action === "push") {
    if (opts.status === "succeeded") {
      details.pushed = true;
      if (opts.branch) details.targetBranch = opts.branch;
    } else if (opts.status === "failed") {
      details.failureStage = "推送分支";
      if (!details.errorSummary && opts.summary) details.errorSummary = clipError(opts.summary);
    }
  } else if (opts.action === "stage" && opts.status === "succeeded") {
    if (!details.targetBranch) details.targetBranch = "dev";
    if (!details.previewUrl) details.previewUrl = "http://127.0.0.1:4519";
    details.deployed = false;
  } else if (opts.action === "stage-ship" && opts.status === "succeeded" && !details.deferredPromote) {
    if (!details.targetBranch) details.targetBranch = "master";
    if (details.deployed === undefined) details.deployed = true;
  } else if (opts.status === "failed" && !details.errorSummary && opts.summary) {
    details.errorSummary = cleanFailureSummary(opts.summary);
  }

  return details;
}

function cleanFailureSummary(summary: string): string {
  // 去掉冗长的「预发布并上线 (stage --ship) 失败：」外壳与尾部本地 log 路径
  let s = summary.trim();
  s = s.replace(/^(?:预发布并上线 \(stage --ship\)|预发布 \(:4519\))\s*失败[：:]\s*/, "");
  s = s.replace(/[（(](?:退出码\s*-?\d+[，,]?\s*)?日志[：:][^）)]+[）)]$/u, "").trim();
  return clipError(s || summary);
}

function readResultFileQuick(resultPath: string | undefined): { exitCode: number; endedAt?: string; hasConflict?: boolean } | null {
  if (!resultPath || !existsSync(resultPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(resultPath, "utf8")) as { exitCode?: unknown; endedAt?: unknown; conflict?: { files?: unknown } };
    if (typeof parsed.exitCode === "number" && Number.isFinite(parsed.exitCode)) {
      const hasConflict = Boolean(parsed.conflict && Array.isArray(parsed.conflict.files) && parsed.conflict.files.length > 0);
      return {
        exitCode: parsed.exitCode,
        ...(typeof parsed.endedAt === "string" && parsed.endedAt ? { endedAt: parsed.endedAt } : {}),
        ...(hasConflict ? { hasConflict: true } : {}),
      };
    }
  } catch { /* 写盘中忽略 */ }
  return null;
}

/** 将 DeliveryJob（结合可选的实时日志与结果文件探测）映射成标准 SessionReceipt。 */
export function buildDeliveryReceipt(
  job: DeliveryJob,
  opts: { decisionId?: string; actionId?: string; title?: string; choiceLabel?: string; sessionId?: string; liveInspect?: boolean } = {},
): SessionReceipt {
  let effectiveStatus: "running" | "succeeded" | "failed" = job.status;
  let endedAt = job.endedAt;
  let pendingAutoConflict = false;
  if (opts.liveInspect && job.status === "running" && !job.conflictResolve && job.resultPath) {
    const res = readResultFileQuick(job.resultPath);
    if (res) {
      // 刚落盘可自动解决的合并冲突（且未达自动解决上限）时，保持 running 态避免界面先闪红失败再变回进行中
      if (res.exitCode !== 0 && res.hasConflict && (job.conflictResolveAttempts ?? 0) < 2 && Boolean(job.trainLabel)) {
        pendingAutoConflict = true;
      } else {
        effectiveStatus = res.exitCode === 0 ? "succeeded" : "failed";
        endedAt = res.endedAt || endedAt || new Date().toISOString();
      }
    }
  }

  const shouldInspectLog = Boolean(job.logPath) && (
    opts.liveInspect
    || effectiveStatus === "running"
    || !job.commitSha
    || (job.action === "stage-ship" && job.deployed === undefined)
    || (job.action === "stage" && !job.previewUrl)
    || (effectiveStatus === "failed" && !job.errorSummary)
  );
  const parsed = shouldInspectLog
    ? inspectDeliveryLog(job.logPath, { action: job.action, status: effectiveStatus, branch: job.branch, url: job.url, summary: job.summary })
    : {};

  const targetBranch = parsed.targetBranch ?? job.targetBranch;
  const commitSha = parsed.commitSha ?? job.commitSha;
  const pushed = parsed.pushed ?? job.pushed ?? (job.action === "pr" || job.action === "push" ? (effectiveStatus === "succeeded" ? true : undefined) : undefined);
  const deployed = parsed.deferredState === "succeeded"
    ? true
    : parsed.deferredState === "failed" || parsed.deferredState === "waiting"
      ? false
      : (parsed.deployed ?? job.deployed);
  const previewUrl = parsed.previewUrl ?? job.previewUrl;
  const prUrl = job.action === "pr"
    ? (job.url || (effectiveStatus !== "failed" ? extractPrUrl(job.summary) : undefined))
    : undefined;
  const failureStage = parsed.failureStage ?? job.failureStage;
  const errorSummary = parsed.errorSummary ?? job.errorSummary ?? (effectiveStatus === "failed" ? cleanFailureSummary(job.summary) : undefined);

  let status: SessionReceiptStatus;
  let phase: string | undefined;

  if (effectiveStatus === "running") {
    if (job.conflictResolve) {
      const cr = job.conflictResolve;
      const shown = cr.files.slice(0, 3).join(", ") + (cr.files.length > 3 ? ` 等 ${cr.files.length} 个` : "");
      status = "running";
      phase = `冲突自动解决中（第 ${cr.attempt}/${cr.maxAttempts} 次：${shown}）`;
    } else if (pendingAutoConflict) {
      status = "running";
      phase = "检测到合并冲突，正在转交原任务自动解决…";
    } else if (parsed.waitingIdle) {
      status = "waiting_idle";
      phase = parsed.activeRuns
        ? `等待生产 Runner 空闲升级生产（当前 ${parsed.activeRuns} 个轮次在跑）`
        : "等待生产 Runner 空闲升级生产";
    } else {
      status = "running";
      phase = parsed.latestStage || (job.action === "stage-ship" ? "预发布验证与上线流水线执行中" : "预发布验证执行中");
    }
  } else if (effectiveStatus === "failed" || parsed.deferredState === "failed") {
    status = "failed";
  } else if (job.action === "stage-ship") {
    if (parsed.deferredState === "waiting") {
      status = "waiting_idle";
      phase = "已合入 master，等待生产 Runner 空闲自动升级生产";
    } else {
      status = "shipped";
    }
  } else if (job.action === "stage") {
    status = "staged";
  } else if (job.action === "pr") {
    status = "pr_opened";
  } else {
    status = "pushed";
  }

  const choiceLabel = opts.choiceLabel || job.choiceLabel || deliveryActionLabel(job.action);
  const title = opts.title || job.title || "交付放行";
  const nowIso = new Date().toISOString();

  return {
    id: job.id,
    kind: "delivery",
    taskId: job.taskId,
    ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
    ...(opts.decisionId ?? job.decisionId ? { decisionId: opts.decisionId ?? job.decisionId } : {}),
    ...(opts.actionId ?? job.actionId ? { actionId: opts.actionId ?? job.actionId } : {}),
    jobId: job.id,
    title,
    choiceLabel,
    actedAt: job.startedAt,
    via: job.via,
    action: job.action,
    status,
    ...(phase ? { phase } : {}),
    updatedAt: endedAt || (status === "running" || status === "waiting_idle" ? nowIso : job.startedAt),
    ...(endedAt && status !== "running" && status !== "waiting_idle" ? { endedAt } : {}),
    ...(job.branch ? { branch: job.branch } : {}),
    ...(targetBranch ? { targetBranch } : {}),
    ...(commitSha ? { commitSha } : {}),
    ...(pushed !== undefined ? { pushed } : {}),
    ...(deployed !== undefined ? { deployed } : {}),
    ...(previewUrl ? { previewUrl } : {}),
    ...(prUrl ? { prUrl } : {}),
    ...(failureStage && status === "failed" ? { failureStage } : {}),
    ...(errorSummary && status === "failed" ? { errorSummary } : {}),
    summary: job.summary,
  };
}

/** 将人工收敛的 signoff Decision 映射为 SessionReceipt（用于暂不发布、搁置、非交付拍板及无对应 job 的历史记录）。 */
export function buildSignoffReceipt(
  d: Decision,
  opts: { id?: string; branch?: string; archivedDeliveryJob?: boolean } = {},
): SessionReceipt | null {
  if (d.kind !== "signoff" || d.state !== "decided" || !d.outcome || d.outcome.by !== "human") return null;
  const actionId = d.actionId || (d.requestId.startsWith("action:") ? d.requestId.slice("action:".length) : undefined);
  const isDelivery = !!actionId?.startsWith("deliver:");
  const actedAt = d.outcome.at || d.requestedAt;
  const id = opts.id || `signoff:${d.id}:${actedAt}`;
  const title = d.subject.brief || (isDelivery ? "交付放行" : "拍板");
  const via = d.outcome.via;

  if (d.outcome.choice === "deny") {
    const reason = typeof d.outcome.answer === "string" && d.outcome.answer.trim() ? d.outcome.answer.trim() : undefined;
    return {
      id,
      kind: isDelivery ? "delivery" : "signoff",
      taskId: d.taskId,
      sessionId: d.sessionId,
      decisionId: d.id,
      ...(actionId ? { actionId } : {}),
      title,
      choiceLabel: isDelivery ? "暂不交付" : "搁置",
      actedAt,
      updatedAt: actedAt,
      endedAt: actedAt,
      ...(via ? { via } : {}),
      ...(reason ? { reason } : {}),
      ...(isDelivery ? { action: "skip" as const } : {}),
      ...(opts.branch ? { branch: opts.branch } : {}),
      status: "shelved",
      summary: reason ? `已搁置（理由：${reason}）` : (isDelivery ? "已暂不交付，分支与工作区保留" : "已搁置"),
    };
  }

  const answer = String(d.outcome.answer || "").trim();
  const deliveryKind = isDelivery ? deliveryKindFromOption(answer) : null;
  if (deliveryKind === "skip") {
    return {
      id,
      kind: "delivery",
      taskId: d.taskId,
      sessionId: d.sessionId,
      decisionId: d.id,
      ...(actionId ? { actionId } : {}),
      title,
      choiceLabel: answer || "暂不发布",
      actedAt,
      updatedAt: actedAt,
      endedAt: actedAt,
      ...(via ? { via } : {}),
      action: "skip",
      ...(opts.branch ? { branch: opts.branch } : {}),
      status: "skipped",
      summary: "已选择暂不发布，分支与工作区保留",
    };
  }

  return {
    id,
    kind: isDelivery ? "delivery" : "signoff",
    taskId: d.taskId,
    sessionId: d.sessionId,
    decisionId: d.id,
    ...(actionId ? { actionId } : {}),
    title,
    choiceLabel: answer || "已确认",
    actedAt,
    updatedAt: actedAt,
    endedAt: actedAt,
    ...(via ? { via } : {}),
    ...(deliveryKind ? { action: deliveryKind } : {}),
    ...(opts.branch ? { branch: opts.branch } : {}),
    status: "decided",
    summary: opts.archivedDeliveryJob
      ? `已点选「${answer}」（早期执行明细已归档，请核对仓库提交记录）`
      : `已选定「${answer}」`,
  };
}

/** 仅当该 signoff 尚未由 runDeliveryAction 写入对应交付作业回执时才持久化一条独立回执。 */
export function recordSignoffReceiptIfNeeded(d: Decision, dataRoot = DATA): SessionReceipt | null {
  if (d.kind !== "signoff" || d.state !== "decided" || d.outcome?.by !== "human") return null;
  const actionId = d.actionId || (d.requestId.startsWith("action:") ? d.requestId.slice("action:".length) : undefined);
  const isDelivery = !!actionId?.startsWith("deliver:");
  if (isDelivery && d.outcome.choice === "answer") {
    const kind = deliveryKindFromOption(d.outcome.answer);
    if (kind && kind !== "skip") {
      // stage-ship / stage / pr / push 已由 runDeliveryAction 落盘带执行状态的回执；这里只补全关联的 decisionId/title，避免重复成两张卡
      const store = sessionReceiptStore(dataRoot);
      const outcomeMs = Date.parse(d.outcome.at || "") || 0;
      const matched = store.list({ taskIds: [d.taskId] })
        .find((r) => r.kind === "delivery" && r.action === kind && (
          r.decisionId === d.id
          || (outcomeMs > 0 && Math.abs((Date.parse(r.actedAt) || 0) - outcomeMs) <= PAIR_WINDOW_MS)
        ));
      if (matched) {
        if (!matched.decisionId || matched.title === "交付放行") {
          return upsertSessionReceipt({
            ...matched,
            decisionId: d.id,
            ...(actionId ? { actionId } : {}),
            title: d.subject.brief || matched.title,
            choiceLabel: d.outcome.answer || matched.choiceLabel,
          }, dataRoot);
        }
        return matched;
      }
      return null;
    }
  }
  const receipt = buildSignoffReceipt(d);
  return receipt ? upsertSessionReceipt(receipt, dataRoot) : null;
}

// ---------------- 持久化存储（data/kernel/session-receipts.jsonl） ----------------

class SessionReceiptStore {
  readonly file: string;
  private map = new Map<string, SessionReceipt>();
  private offset = 0;
  private ino = -1;
  private carry: Buffer = Buffer.alloc(0);

  constructor(readonly dataRoot: string) {
    this.file = join(dataRoot, "kernel", "session-receipts.jsonl");
  }

  private reset(ino = -1): void {
    this.map.clear();
    this.offset = 0;
    this.carry = Buffer.alloc(0);
    this.ino = ino;
  }

  private refresh(): void {
    let fd: number;
    try { fd = openSync(this.file, "r"); } catch { if (this.offset) this.reset(); return; }
    try {
      const st = fstatSync(fd);
      if (st.ino !== this.ino || st.size < this.offset) this.reset(st.ino);
      if (st.size === this.offset) return;
      const buf = Buffer.alloc(st.size - this.offset);
      readSync(fd, buf, 0, buf.length, this.offset);
      this.offset = st.size;
      const all = this.carry.length ? Buffer.concat([this.carry, buf]) : buf;
      const cut = all.lastIndexOf(0x0a);
      this.carry = cut < 0 ? all : all.subarray(cut + 1);
      if (cut < 0) return;
      let bad = 0;
      for (const line of all.subarray(0, cut).toString("utf8").split("\n")) {
        if (!line.trim()) continue;
        try {
          const r = JSON.parse(line) as SessionReceipt;
          if (!r || typeof r.id !== "string" || !r.id || typeof r.taskId !== "string" || !VALID_STATUSES.has(r.status)) {
            bad++;
            continue;
          }
          this.map.set(r.id, r);
        } catch {
          bad++;
        }
      }
      if (bad) log(`session-receipts.jsonl: 跳过 ${bad} 行坏记录`);
    } finally {
      closeSync(fd);
    }
  }

  private endsMidLine(): boolean {
    let fd: number;
    try { fd = openSync(this.file, "r"); } catch { return false; }
    try {
      const size = fstatSync(fd).size;
      if (!size) return false;
      const b = Buffer.alloc(1);
      readSync(fd, b, 0, 1, size - 1);
      return b[0] !== 0x0a;
    } finally {
      closeSync(fd);
    }
  }

  upsert(receipt: SessionReceipt): SessionReceipt {
    mkdirSync(join(this.dataRoot, "kernel"), { recursive: true });
    this.refresh();
    appendFileSync(this.file, (this.endsMidLine() ? "\n" : "") + JSON.stringify(receipt) + "\n", { mode: 0o600 });
    this.refresh();
    return structuredClone(this.map.get(receipt.id) ?? receipt);
  }

  list(filter: { taskIds?: readonly string[]; sessionIds?: readonly string[] } = {}): SessionReceipt[] {
    this.refresh();
    const tSet = filter.taskIds?.length ? new Set(filter.taskIds.filter(Boolean)) : null;
    const sSet = filter.sessionIds?.length ? new Set(filter.sessionIds.filter(Boolean)) : null;
    const out: SessionReceipt[] = [];
    for (const r of this.map.values()) {
      if (tSet || sSet) {
        const hitTask = !!(tSet && tSet.has(r.taskId));
        const hitSession = !!(sSet && r.sessionId && sSet.has(r.sessionId));
        if (!hitTask && !hitSession) continue;
      }
      out.push(structuredClone(r));
    }
    return out.sort((a, b) => a.actedAt.localeCompare(b.actedAt) || a.id.localeCompare(b.id));
  }
}

const stores = new Map<string, SessionReceiptStore>();

function sessionReceiptStore(dataRoot = DATA): SessionReceiptStore {
  let s = stores.get(dataRoot);
  if (!s) {
    s = new SessionReceiptStore(dataRoot);
    stores.set(dataRoot, s);
  }
  return s;
}

export function upsertSessionReceipt(receipt: SessionReceipt, dataRoot = DATA): SessionReceipt {
  return sessionReceiptStore(dataRoot).upsert(receipt);
}

export function listSessionReceipts(filter: { taskIds?: readonly string[]; sessionIds?: readonly string[]; dataRoot?: string } = {}): SessionReceipt[] {
  return sessionReceiptStore(filter.dataRoot ?? DATA).list(filter);
}

export function resetSessionReceiptStoreForTest(dataRoot?: string): void {
  if (dataRoot) stores.delete(dataRoot);
  else stores.clear();
}

// ---------------- 会话投影（持久化回执 + 历史 DeliveryJob / Decision 兼容合流） ----------------

function readDeliveryJobsRaw(dataRoot: string): DeliveryJob[] {
  const f = join(dataRoot, "rooms", "delivery-jobs.json");
  if (!existsSync(f)) return [];
  try {
    const parsed = JSON.parse(readFileSync(f, "utf8"));
    return Array.isArray(parsed) ? (parsed as DeliveryJob[]) : [];
  } catch {
    return [];
  }
}

/** 投影一个会话（含跨引擎接力链）的全部交付/拍板回执，兼容历史已有 delivery-jobs.json 与 decisions.jsonl。 */
export function projectSessionReceipts(opts: {
  taskIds: readonly string[];
  sessionIds?: readonly string[];
  dataRoot?: string;
}): SessionReceipt[] {
  const dataRoot = opts.dataRoot ?? DATA;
  const taskIdSet = new Set(opts.taskIds.filter(Boolean));
  const sessionIdSet = new Set((opts.sessionIds ?? []).filter(Boolean));
  if (!taskIdSet.size && !sessionIdSet.size) return [];

  const byId = new Map<string, SessionReceipt>();
  const jobs = readDeliveryJobsRaw(dataRoot).filter((j) => taskIdSet.has(j.taskId));
  const jobById = new Map(jobs.map((j) => [j.id, j]));

  // 1. 先载入持久化回执；若交付仍在进行中或延迟等待空闲，结合实时日志/结果文件刷新展示态（纯只读）
  for (const stored of sessionReceiptStore(dataRoot).list({ taskIds: [...taskIdSet], sessionIds: [...sessionIdSet] })) {
    if (stored.kind === "delivery" && stored.jobId && (stored.status === "running" || stored.status === "waiting_idle")) {
      const job = jobById.get(stored.jobId);
      if (job) {
        const live = buildDeliveryReceipt(job, {
          decisionId: stored.decisionId,
          actionId: stored.actionId,
          title: stored.title,
          choiceLabel: stored.choiceLabel,
          sessionId: stored.sessionId,
          liveInspect: true,
        });
        byId.set(stored.id, { ...stored, ...live });
        continue;
      }
    }
    byId.set(stored.id, stored);
  }

  // 2. 兼容历史 DeliveryJob（尚无 session-receipts.jsonl 记录的旧任务，如升级前已跑完的交付）
  for (const job of jobs) {
    if (byId.has(job.id)) continue;
    byId.set(job.id, buildDeliveryReceipt(job, { liveInspect: true }));
  }

  // 3. 兼容历史已收敛的人工 signoff Decision（自动与同时间窗 DeliveryJob 配对去重，不画重复卡）
  let decisions: Decision[] = [];
  try {
    decisions = decisionStore(dataRoot)
      .list()
      .filter((d) =>
        d.kind === "signoff"
        && d.state === "decided"
        && d.outcome?.by === "human"
        && (taskIdSet.has(d.taskId) || sessionIdSet.has(d.sessionId)),
      );
  } catch { /* 容错 */ }

  for (const d of decisions) {
    const actedAt = d.outcome?.at || d.requestedAt;
    const actedMs = Date.parse(actedAt) || 0;
    const actionId = d.actionId || (d.requestId.startsWith("action:") ? d.requestId.slice("action:".length) : undefined);
    const isDelivery = !!actionId?.startsWith("deliver:");
    const deliveryKind = isDelivery && d.outcome?.choice === "answer" ? deliveryKindFromOption(d.outcome.answer) : null;

    // 已经存在相同 decisionId 且时间贴近的持久化回执 → 直接跳过避免重复
    const alreadyStored = [...byId.values()].some((r) =>
      r.decisionId === d.id
      && (r.id === `signoff:${d.id}:${actedAt}` || (actedMs > 0 && Math.abs((Date.parse(r.actedAt) || 0) - actedMs) <= PAIR_WINDOW_MS)),
    );
    if (alreadyStored) continue;

    // 历史交付放行 decision 与同时间窗 DeliveryJob 配对：把决策标题/选项补齐到 job 回执上，不另起一张卡
    if (deliveryKind && deliveryKind !== "skip") {
      const paired = [...byId.values()].find((r) =>
        r.kind === "delivery"
        && r.taskId === d.taskId
        && r.action === deliveryKind
        && actedMs > 0
        && Math.abs((Date.parse(r.actedAt) || 0) - actedMs) <= PAIR_WINDOW_MS,
      );
      if (paired) {
        byId.set(paired.id, {
          ...paired,
          decisionId: d.id,
          ...(actionId ? { actionId } : {}),
          title: d.subject.brief || paired.title,
          choiceLabel: d.outcome?.answer || paired.choiceLabel,
          ...(d.outcome?.via && !paired.via ? { via: d.outcome.via } : {}),
        });
        continue;
      }
      // 超过 delivery-jobs.json 200 条上限的老记录：仍忠实展示用户当年点过什么，不编造上线成功
      const fallback = buildSignoffReceipt(d, { archivedDeliveryJob: true });
      if (fallback && !byId.has(fallback.id)) byId.set(fallback.id, fallback);
      continue;
    }

    const receipt = buildSignoffReceipt(d);
    if (receipt && !byId.has(receipt.id)) byId.set(receipt.id, receipt);
  }

  return [...byId.values()].sort((a, b) => a.actedAt.localeCompare(b.actedAt) || a.id.localeCompare(b.id));
}

export function formatReceiptFallbackText(r: SessionReceipt): string {
  const statusText: Record<SessionReceiptStatus, string> = {
    running: "交付执行中",
    waiting_idle: "等待 Runner 空闲升级生产",
    shipped: "已上线生产",
    staged: "已放预发布",
    pr_opened: "已开 PR",
    pushed: "已推送分支",
    skipped: "已选择暂不发布",
    shelved: "已搁置",
    decided: "已拍板",
    failed: "交付失败",
  };
  const parts = [`${statusText[r.status]} · ${r.choiceLabel}`];
  if (r.branch && r.targetBranch && r.targetBranch !== r.branch) parts.push(`${r.branch} → ${r.targetBranch}`);
  else if (r.branch) parts.push(r.branch);
  if (r.commitSha) parts.push(`@${r.commitSha}`);
  if (r.prUrl) parts.push(r.prUrl);
  else if (r.previewUrl) parts.push(r.previewUrl);
  if (r.phase && (r.status === "running" || r.status === "waiting_idle")) parts.push(r.phase);
  if (r.errorSummary && r.status === "failed") parts.push(r.errorSummary);
  if (r.reason && r.status === "shelved") parts.push(`理由：${r.reason}`);
  return parts.join(" · ");
}

export function receiptToDevMsg(r: SessionReceipt): DevMsg {
  return {
    role: "system",
    name: "delivery-receipt",
    text: formatReceiptFallbackText(r),
    ts: r.actedAt,
    receipt: r,
  };
}

/** 将结构化回执按 actedAt 稳定插入展示流：绝不打乱原有消息的相对顺序，无时间戳的邻近元信息保持原位。 */
export function mergeReceiptsIntoMessages(messages: readonly DevMsg[], receipts: readonly SessionReceipt[]): DevMsg[] {
  if (!receipts.length) return [...messages];
  const out = [...messages];
  const ordered = [...receipts].sort((a, b) => a.actedAt.localeCompare(b.actedAt) || a.id.localeCompare(b.id));
  for (const r of ordered) {
    const msg = receiptToDevMsg(r);
    const rMs = Date.parse(r.actedAt);
    if (!Number.isFinite(rMs)) {
      out.push(msg);
      continue;
    }
    let idx = out.length;
    for (let i = 0; i < out.length; i++) {
      const mMs = Date.parse(out[i]?.ts || "");
      if (Number.isFinite(mMs) && mMs > rMs) {
        idx = i;
        break;
      }
    }
    out.splice(idx, 0, msg);
  }
  return out;
}

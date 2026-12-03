// Runner 审批的纯判定件 + 定时兜底的节奏。判定链本身在 kernel/approval/service.ts（ApprovalService，审批唯一入口）：
//   consume 拉到 approval-requested → kickRunnerApprovalSweep → ApprovalService.onRequested（策略先于可见）；
//   daemon 每 60s → sweepRunnerApprovals → ApprovalService.sweep（重启补漏、6 小时超时、对账）。
// 这里不再自己 respondApproval / openAction / 发卡——以前这里是第二套判断，策略在 sweep 里事后作答，列表先闪「待批准」再消失。
// 留在这里的是两边共用的纯函数：journal 分类（classifyApprovals）、策略取证（policyVerdict）、规则键（approvalRuleToRemember）。
import { DATA, log, run } from "../../util.ts";
import { judgeToolUse, type PolicyVerdict } from "../../approval-policy.ts";
import { toolBrief } from "./runner-consumer.ts";
import { auditKey, logDecision, type RuleKind } from "../../approval.ts";

/** 与 legacy PERM_TIMEOUT_MS 同值：挂起等人，6 小时才兜底拒绝（防会话永久泄漏）。 */
export const RUNNER_PERM_TIMEOUT_MS = 6 * 60 * 60_000;

const TERMINAL = new Set(["completed", "failed", "interrupted", "unknown-outcome"]);

export interface ApprovalEventLike { type: string; commandId: string; sessionId: string; runId: string; approvalRequestId?: string; at: string; }
export interface ApprovalCommandLike { commandId: string; kind: string; sessionId: string; runId?: string; approvalRequestId?: string; }
export interface PendingApproval { sessionId: string; runId: string; requestId: string; at: string; event: ApprovalEventLike; stale: boolean; }
export interface ResolvedApproval { sessionId: string; runId?: string; requestId: string; resolution: "answered" | "turn-ended"; answeredBy?: string; }

/** 纯判定：journal 记录 → pending（含 stale 标记）与 resolved 两组。无 IO，便于单测。 */
export function classifyApprovals(
  events: readonly ApprovalEventLike[],
  commands: readonly ApprovalCommandLike[],
  now: number,
  timeoutMs = RUNNER_PERM_TIMEOUT_MS,
): { pending: PendingApproval[]; resolved: ResolvedApproval[] } {
  const terminalCommands = new Set(events.filter((e) => TERMINAL.has(e.type)).map((e) => e.commandId));
  // 按 (sessionId, runId, requestId) 精准配对，避免同一会话跨重启/跨轮复用 requestId（如 AGY 进程内自增 "1"）被历史答复吞掉；
  // answeredLegacy 仅兼容未提供 runId 的旧测试夹具（真实 RunnerCommandRecord 必带 runId）。
  const answeredByRun = new Map<string, string>();
  const answeredLegacy = new Map<string, string>();
  for (const c of commands) {
    if (c.kind !== "approval-response" || !c.approvalRequestId) continue;
    // 答复只有落到 completed/failed 终态才算数——in-flight 的答复下一轮再看，避免误 resolve
    if (events.some((e) => e.commandId === c.commandId && ["completed", "failed"].includes(e.type))) {
      if (c.runId) answeredByRun.set(`${c.sessionId}\0${c.runId}\0${c.approvalRequestId}`, c.commandId);
      else answeredLegacy.set(`${c.sessionId}\0${c.approvalRequestId}`, c.commandId);
    }
  }
  const pending: PendingApproval[] = [], resolved: ResolvedApproval[] = [];
  for (const e of events) {
    if (e.type !== "approval-requested" || !e.approvalRequestId) continue;
    const by = answeredByRun.get(`${e.sessionId}\0${e.runId}\0${e.approvalRequestId}`)
      ?? answeredLegacy.get(`${e.sessionId}\0${e.approvalRequestId}`);
    if (by) { resolved.push({ sessionId: e.sessionId, runId: e.runId, requestId: e.approvalRequestId, resolution: "answered", answeredBy: by }); continue; }
    if (terminalCommands.has(e.commandId)) { resolved.push({ sessionId: e.sessionId, runId: e.runId, requestId: e.approvalRequestId, resolution: "turn-ended" }); continue; }
    const at = Date.parse(e.at) || 0;
    pending.push({ sessionId: e.sessionId, runId: e.runId, requestId: e.approvalRequestId, at: e.at, event: e, stale: now - at > timeoutMs });
  }
  return { pending, resolved };
}

function briefFromPayload(payload: unknown): { question: boolean; brief: string; questionText?: string; options: string[]; toolName: string; input: any } {
  const p = payload as any;
  if (p?.kind === "question") {
    const q = typeof p.question === "string" ? p.question : "agent 有问题要问";
    const options = Array.isArray(p.options) ? p.options.filter((o: unknown) => typeof o === "string").slice(0, 4) : [];
    return { question: true, brief: `${q.slice(0, 140)}${options.length ? `（选项: ${options.join(" / ")}）` : ""}`, questionText: q, options, toolName: "AskUserQuestion", input: {} };
  }
  const toolName = typeof p?.toolName === "string" ? p.toolName : "unknown-tool", input = p?.input && typeof p.input === "object" ? p.input : {};
  return { question: false, brief: `${toolName}: ${toolBrief(input)}`, options: [], toolName, input };
}

/** 审批载荷 → 「总是批准」要记的规则键（与 legacy 同一套 patternFor 归纳）。问题类、认不出工具的不记，返回 null。 */
export function approvalRuleToRemember(payload: unknown): { toolName: string; input: any; brief: string; kind: RuleKind; pattern: string } | null {
  const meta = briefFromPayload(payload);
  if (meta.question || meta.toolName === "unknown-tool") return null;
  return { toolName: meta.toolName, input: meta.input, brief: meta.brief, ...auditKey(meta.toolName, meta.input) };
}

/** 会话被切到「全部放行」（Kernel 授权 bypass/full-access）：工具类请求直接放行，提问（AskUserQuestion）永远等人答——
 *  判据同 approvalRuleToRemember 非空。没选 bypass 派出去的会话，本轮的 CLI 是按逐条审批拉起来的，切换只改下一轮的
 *  启动参数；这一轮剩下冒出来的请求靠审批投影按这个授权收掉（2026-10-17：会话里没有任何办法放开，只能一条条点）。 */
export function approveAllGranted(access: string | undefined): boolean { return access === "bypass" || access === "full-access"; }
export function logApproveAll(taskId: string, requestId: string, remembered: NonNullable<ReturnType<typeof approvalRuleToRemember>>, dataRoot = DATA): void {
  logDecision({ taskId, requestId, toolName: remembered.toolName, kind: remembered.kind, pattern: remembered.pattern, decision: "auto-allow", by: "system", detail: `全部放行 · ${remembered.brief}` }, dataRoot);
}

// —— 审批策略（approval-policy.ts）：工作区里的常规动作 Kernel 直接答，合主干 / 发版 / 对外 / 外面 / 凭据才问人 ——
export interface PolicyConfig { enabled: boolean; protectedBranches: string[]; selfPorts?: number[] }
/** 不给默认参数：传 undefined 会掉进默认值读到运行环境的 config.json（测试在 dev 上吃到真配置就是这么挂的） */
export function policyConfig(raw: any, selfPort?: unknown): PolicyConfig {
  const list = Array.isArray(raw?.protectedBranches) ? raw.protectedBranches.filter((b: unknown): b is string => typeof b === "string" && !!b.trim()) : [];
  const port = Number(selfPort);
  return { enabled: raw?.enabled === true, protectedBranches: list.length ? list : ["main", "master", "release", "release/*"], selfPorts: Number.isSafeInteger(port) && port > 0 && port !== 4517 ? [port, 4517] : [4517] };
}
export interface PolicyLookups { branch(cwd: string): Promise<string | null>; prBase(cwd: string, pr: string): Promise<string | null> }
const realLookups: PolicyLookups = {
  async branch(cwd) { const r = await run(["git", "-C", cwd, "rev-parse", "--abbrev-ref", "HEAD"], { timeoutMs: 10_000 }); const b = r.stdout.trim(); return r.code === 0 && b && b !== "HEAD" ? b : null; },
  async prBase(cwd, pr) { const r = await run(["gh", "pr", "view", ...(pr === "current" ? [] : [pr]), "--json", "baseRefName", "-q", ".baseRefName"], { cwd, timeoutMs: 20_000 }); const b = r.stdout.trim(); return r.code === 0 && b ? b : null; },
};
/** 这条审批策略怎么判。null = 策略不管（没开、是提问、会话已全部放行、认不出载荷）——照旧走规则和人工。
 *  要查 PR 合到哪的，查一次再判；查不到就问人 */
export async function policyVerdict(payload: unknown, session: { cwd: string; extraDirs?: string[]; access?: string } | null, conf: PolicyConfig, lookups: PolicyLookups = realLookups): Promise<PolicyVerdict | null> {
  if (!conf.enabled || !session || approveAllGranted(session.access)) return null;
  const meta = briefFromPayload(payload);
  if (meta.question || meta.toolName === "unknown-tool") return null;
  const roots = [session.cwd, ...(session.extraDirs ?? [])].filter(Boolean);
  const base = { roots, branch: await lookups.branch(session.cwd).catch(() => null), protectedBranches: conf.protectedBranches, selfPorts: conf.selfPorts ?? [4517] };
  const first = judgeToolUse(meta.toolName, meta.input, base);
  if (first.decision !== "ask" || !first.needPrBase) return first;
  const target = await lookups.prBase(session.cwd, first.needPrBase).catch(() => null);
  if (!target) return first;
  return judgeToolUse(meta.toolName, meta.input, { ...base, prBases: { [first.needPrBase]: target } });
}

let kickTimer: ReturnType<typeof setTimeout> | null = null;

/** consume 拉到新审批时由 daemon 调：100ms 内多次触发合并成一轮（ApprovalService 自己也是单飞：正在跑就排一轮补跑） */
export function kickRunnerApprovalSweep(dataRoot = DATA): void {
  if (kickTimer) return;
  kickTimer = setTimeout(() => {
    kickTimer = null;
    void import("../approval/service.ts").then((m) => m.approvalService(dataRoot).onRequested()).catch((e) => log(`approval (kick): ${e instanceof Error ? e.name : "unknown"}`));
  }, 100);
}

/** daemon 每 60s 调一次：ApprovalService 的同一条链 + 超时 + 对账。policy 只给测试注入策略配置 / 现查函数（另起一个实例，不污染单例） */
export async function sweepRunnerApprovals(dataRoot = DATA, policy: { conf?: PolicyConfig; lookups?: PolicyLookups } = {}): Promise<void> {
  const { ApprovalService, approvalService } = await import("../approval/service.ts");
  const svc = policy.conf || policy.lookups ? new ApprovalService(dataRoot, { policy }) : approvalService(dataRoot);
  await svc.sweep();
}

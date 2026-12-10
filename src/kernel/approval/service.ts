// ApprovalService：审批唯一的入口。Runner 的 approval-requested 一到（consume 钩子 → onRequested）就按
// 档位 → 策略 → 规则判（decision.ts judge）：能自动答的当场 respondApproval 并记一条 decided Decision，
// 不进 pending、不弹任何东西；只有真要问人的才写一条 pending Decision，才触发横幅 / 飞书卡 / SSE。
// 人工作答（网页 / 飞书 / 移动端 / 旧 /api/dev/decision）一律走 decide：幂等，已收敛的再答 409。
// 60s sweep 只是同一条链的兜底（daemon 重启补漏、6 小时超时、轮次结束 / 别处答过的对账），不是第二套判断。
//
// 依赖方向：Kernel 层；Provider 不得反向依赖它。notify / 飞书卡 / Action 只在真实数据根（DATA）上触发，
// 测试用临时数据根时整条可见性链静默（同 approval-sweep 以前的做法：它们本来就写 DATA）。
import { readFileSync } from "fs";
import { join } from "path";
import { DATA, cfg, log } from "../../util.ts";
import { auditKey, logDecision, matchRule, rememberLimit, rememberRules, rulesFileFor, type RememberChoice } from "../../approval.ts";
import type { SessionRecord } from "../../sessions/repository.ts";
import type { SessionService } from "../sessions/contracts.ts";
import {
  approvalRuleToRemember, classifyApprovals, logApproveAll, policyConfig, policyVerdict, RUNNER_PERM_TIMEOUT_MS,
  type PendingApproval, type PolicyConfig, type PolicyLookups,
} from "../sessions/approval-sweep.ts";
import {
  approvalModeOf, decisionId, DecisionError, judge, subjectFromPayload, validateDecide,
  type ApprovalMode, type Decision, type DecisionOutcome, type DecisionState, type DecisionVia, rememberLimitOf, riskyOf, withRememberLimit } from "./decision.ts";
import { decisionStore, type DecisionStore } from "./store.ts";
import { noticeTime, recordNotice } from "./notices.ts";
import { recordSignoffReceiptIfNeeded } from "../../session-receipts.ts";
import { actionIdOf, bridgeable, settleFromAction, signoffFromAction, signoffId, signoffSubjectChanged, type SignoffAction } from "./signoff.ts";
import { createLimiter, parsePrecheck, precheckable, precheckArgv, precheckPrompt, PRECHECK_CONCURRENCY, PRECHECK_TIMEOUT_SEC_DEFAULT, type PrecheckExec } from "./precheck.ts";

export { DecisionError };
export type ApprovalSessionPort = Pick<SessionService, "respondApproval" | "setAccess">;
export interface ApprovalDeps {
  /** 给某个任务拿会话服务（默认 createSessionService）；测试注入假的 */
  sessions?: (taskId: string) => ApprovalSessionPort | Promise<ApprovalSessionPort>;
  policy?: { conf?: PolicyConfig; lookups?: PolicyLookups };
  /** 真要问人时的可见性副作用（横幅 + 飞书卡）。默认只在 DATA 根上发 */
  onPending?: (d: Decision) => void;
  now?: () => number;
  /** 判过、没人在线也看得见的宽限：超过它还没有 Decision 的请求在会话里照常露出来（防这条链自己坏了把审批藏起来） */
  unjudgedGraceMs?: number;
  /** 通知到手机（飞书卡）。返回 ok = 真的发出去了，才写 Decision.notified。默认只在 DATA 根上用 lark-cards */
  phone?: PhoneNotifier;
  /** 拍板类 Decision 背后的 Action（signoff.ts）。默认只在 DATA 根上用 actions.ts + action-choice.ts */
  actions?: SignoffActionPort;
  /** taskId → 会话 id（拍板绑到那件事的会话）；默认查 SessionRepository.getByTaskId，查不到就用 taskId */
  sessionOfTask?: (taskId: string) => string | null | Promise<string | null>;
  /** Codex 预审（precheck.ts）。默认只在 DATA 根上读 cfg.approval.precheck、起真 codex */
  precheck?: PrecheckDeps;
}
export interface PhoneNotifier { send(d: Decision, opts: { reminder: boolean }): Promise<{ ok: boolean }> }
export interface SignoffActionPort {
  /** 最近的 Action（open / snoozed + 24 小时内收掉的；listActions(true)） */
  list(): SignoffAction[] | Promise<SignoffAction[]>;
  /** 与 /api/actions/choose 同一条路（action-choice.ts chooseActionOption）：记 notice → 回调扩展 → 关卡 */
  choose(actionId: string, option: string, via: DecisionVia): Promise<{ status: number; body: { ok: boolean; msg: string } }>;
  /** 搁置：Action 置 dismissed。认不到返回 false */
  shelve(actionId: string): boolean;
}
export interface PrecheckDeps {
  enabled?: () => boolean;
  timeoutSec?: () => number;
  bin?: () => string;
  exec?: PrecheckExec;
  /** 任务 cwd（不存在就用 daemon 的 cwd）；默认读会话记录的 cwd */
  cwdOf?: (d: Decision) => string | Promise<string>;
}

/** 等待超过它还没通知到手机：补发一张带深链的提醒卡（DESIGN.md §9.8）。常量，不做配置 */
export const REMIND_AFTER_MS = 10 * 60_000;

/** 新到的请求判完之前不在任何界面出现；判定链坏了也不能把它永远藏起来——超过这个宽限照常露出（规则 9） */
export const UNJUDGED_GRACE_MS = 90_000;
const TIMEOUT_MESSAGE = "6 小时无人审批，兜底拒绝；请换安全方式继续";

/** visible：这条该不该让界面知道——要问人的、人答的、以及从 pending 离开的（超时 / 别处答过 / 切全部放行）。
 *  策略 / 规则当场自动放行、从没露过面的不算：远程移动端的 SSE 没必要收到每一条自动放行的完整命令（评审第 17 条） */
type DecisionListener = (d: Decision, dataRoot: string, meta: { visible: boolean }) => void;
let listener: DecisionListener | null = null;
/** server.ts 挂 SSE 广播（`decision` 事件）。只一个监听者：多处要知道就在那一处分发 */
export function onDecisionChanged(fn: DecisionListener | null): void {
  listener = fn;
  // server.ts 启动时挂广播：顺手把 DATA 根的单例建起来，拍板桥（installSignoffBridge）随之挂上，不必等第一轮 60s sweep
  if (fn && process.env.NODE_ENV !== "test") queueMicrotask(() => { try { approvalService(DATA); } catch { /* 建不起来就等 sweep */ } });
}

const notApproachable = (e: any) => e?.code === "SESSION_APPROVAL_NOT_PENDING" || /approval_stale|NOT_PENDING/.test(String(e?.code ?? e?.message ?? ""));
const errName = (e: any) => String(e?.code ?? (e instanceof Error ? e.name : "unknown"));
const taskIdOf = (s: Pick<SessionRecord, "taskIds" | "id">) => s.taskIds[0] ?? s.id;

/** GET /api/decisions 的 limit：缺省 200，上限 1000（超过按 1000 截，总数看 X-Total-Count）；不是正整数回 null（接口 400） */
export const DECISIONS_LIMIT_DEFAULT = 200;
export const DECISIONS_LIMIT_MAX = 1000;
export function parseDecisionsLimit(raw: string | null): number | null {
  if (raw === null || raw === "") return DECISIONS_LIMIT_DEFAULT;
  if (!/^\d+$/.test(raw)) return null;
  const n = Number(raw);
  return n >= 1 ? Math.min(n, DECISIONS_LIMIT_MAX) : null;
}

const latestAt = (d: Decision) => d.outcome?.at ?? d.requestedAt;
const byId = (a: Decision, b: Decision) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const byRequestedAsc = (a: Decision, b: Decision) => a.requestedAt.localeCompare(b.requestedAt) || byId(a, b);
const byLatestDesc = (a: Decision, b: Decision) => latestAt(b).localeCompare(latestAt(a)) || byId(a, b);

export class ApprovalService {
  readonly store: DecisionStore;
  private readonly inflight = new Set<string>();
  private running: Promise<void> | null = null; private again = false;
  constructor(readonly dataRoot: string, private readonly deps: ApprovalDeps = {}) { this.store = decisionStore(dataRoot); }
  private now(): number { return this.deps.now?.() ?? Date.now(); }
  private async sessions(taskId: string): Promise<ApprovalSessionPort> {
    if (this.deps.sessions) return this.deps.sessions(taskId);
    const { createSessionService } = await import("../../session-service.ts");
    return createSessionService(taskId, [], this.dataRoot);
  }
  private async repo() { const { SessionRepository } = await import("../../sessions/repository.ts"); return new SessionRepository(this.dataRoot); }

  // ---------------- 读 ----------------
  /** 排序稳定（同一时刻按 id 定序）：pending 按 requestedAt 升序（先来的先答）；其余按 outcome.at（没有就 requestedAt）降序。
   *  limit 只截断排好序的结果，调用方要知道截掉了多少就看 total（接口回 X-Total-Count）。 */
  list(filter: { state?: DecisionState; taskId?: string; limit?: number } = {}): Decision[] {
    return this.listPage(filter).items;
  }
  listPage(filter: { state?: DecisionState; taskId?: string; limit?: number } = {}): { items: Decision[]; total: number } {
    const all = this.store.list().filter((d) => (!filter.state || d.state === filter.state) && (!filter.taskId || d.taskId === filter.taskId))
      .sort(filter.state === "pending" ? byRequestedAsc : byLatestDesc);
    return { items: filter.limit === undefined ? all : all.slice(0, Math.max(0, filter.limit)), total: all.length };
  }
  get(id: string): Decision | null { return this.store.get(id); }

  /** 会话 DTO 的 pending[]：从 Decision 投影。判过要问人的带 decisionId / policy；已收敛的去掉（答复在路上时不再闪一下）；
   *  还没判的先不露，超过宽限仍没判的照常露出（decisionId=null，旧接口照样能答）。 */
  overlayPending(sessionId: string, pending: readonly unknown[]): unknown[] {
    const out: unknown[] = [], grace = this.deps.unjudgedGraceMs ?? UNJUDGED_GRACE_MS, now = this.now();
    for (const raw of pending) {
      const p = raw as Record<string, any>;
      const d = typeof p?.requestId === "string" ? this.store.byRequestId(sessionId, p.requestId, typeof p?.runId === "string" ? p.runId : undefined) : null;
      // rememberLimit：直接用 Decision 上的派生字段（rememberLimitOf 一处算；未判的旧形状才在这里现算）
      // 提问再带上 Decision 归一化过的问句 / 选项（含 description）/ multiSelect：Runner 的旧形状只有选项文字，丢了多选
      if (d) { if (d.state === "pending") out.push({ ...p, decisionId: d.id, kind: d.kind, policy: d.policy, rememberLimit: d.rememberLimit, ...(d.notified ? { notified: d.notified } : {}), ...(d.precheck ? { precheck: d.precheck } : {}), ...(d.kind === "question" ? { question: d.subject.question ?? "", options: d.subject.options ?? [], multiSelect: d.subject.multiSelect === true } : {}) }); continue; }
      const at = Date.parse(String(p?.at ?? "")) || 0;
      if (now - at > grace) out.push({ ...p, decisionId: null, policy: null, rememberLimit: p?.toolName === "AskUserQuestion" ? "none" : rememberLimit(String(p?.toolName ?? ""), p?.input ?? {}) });
    }
    return out;
  }
  revision(sessionId: string): number { return this.store.revision(sessionId); }
  /** 这个会话里已过宽限、还没有 Decision 的请求数：会话指纹带上它（评审第 8 条）。判定链坏了时 overlayPending 90s 后会把
   *  这些请求露出来，但指纹不变的话索引不重写，/api/dev/recent 和看板永远看不到。只数没判过的：数字只在跨过宽限那一刻变 */
  overdueUnjudged(sessionId: string, requests: readonly { requestId: string; at: string }[]): number {
    const grace = this.deps.unjudgedGraceMs ?? UNJUDGED_GRACE_MS, now = this.now();
    let n = 0;
    for (const r of requests) if (now - (Date.parse(r.at) || 0) > grace && !this.store.byRequestId(sessionId, r.requestId)) n++;
    return n;
  }

  // ---------------- 判定链 ----------------
  /** Runner 的 approval-requested 一到就调：同一条链跑一轮（只做「判新到的」与对账，不判超时） */
  onRequested(): Promise<void> { return this.process(false); }
  /** 60s 兜底：同一条链 + 6 小时超时 + 压实 */
  sweep(): Promise<void> { return this.process(true); }

  private process(sweep: boolean): Promise<void> {
    if (this.running) { this.again ||= true; if (sweep) this.againSweep = true; return this.running; }
    this.running = (async () => {
      try {
        await this.pass(sweep); if (sweep) await this.sweepExtras();
        while (this.again) { const s = this.againSweep; this.again = false; this.againSweep = false; await this.pass(s); if (s) await this.sweepExtras(); }
      }
      finally { this.running = null; }
    })();
    return this.running;
  }
  private againSweep = false;

  private async pass(sweep: boolean): Promise<void> {
    const { RunnerCommandJournal, RunnerEventJournal } = await import("../../runner/journals.ts");
    const eventJournal = new RunnerEventJournal(this.dataRoot);
    let events, commands;
    try { events = eventJournal.readStrict(); commands = new RunnerCommandJournal(this.dataRoot).readStrict(); }
    catch { return; /* journal 尚不存在 / 暂不可读：下一轮再看 */ }
    const { pending, resolved } = classifyApprovals(events, commands, this.now(), RUNNER_PERM_TIMEOUT_MS);
    const repo = await this.repo();
    const sessionOf = (id: string): SessionRecord | null => { try { return repo.getById(id); } catch { return null; } };
    const payloadOf = (p: PendingApproval): unknown => { try { const raw = eventJournal.readPayload(p.event as any); return raw ? JSON.parse(raw) : null; } catch { return null; } };

    // 升级前旧 sweep 已经为它们发过横幅 / 飞书卡（approval-sweep.json 记着）：判成 pending 也不再发第二次
    const notifiedBefore = this.dataRoot === DATA ? legacyNotifiedKeys(this.dataRoot) : new Set<string>();
    for (const p of pending) {
      const s = sessionOf(p.sessionId);
      if (!s) continue;
      const { id, existing: d } = this.resolveDecisionId(taskIdOf(s), p);
      if (this.inflight.has(id)) continue;
      this.inflight.add(id);
      try {
        // 停机超过 6 小时再起来：首见就已超时——直接兜底拒绝收敛，不先发卡再在 60s 后超时（评审第 6 条）
        if (!d && p.stale) await this.expire(this.baseDecision(p, payloadOf(p), s, id), "timeout");
        else if (!d) await this.intake(p, payloadOf(p), s, notifiedBefore.has(`${p.sessionId}:${p.requestId}`), id);
        else if (d.state === "pending" && approvalModeOf(s) === "all-access" && d.kind !== "question") { if (await this.autoAnswer(d, "all-access", payloadOf(p)) === "gone") this.markGone(d); }
        else if (d.state === "pending" && sweep && p.stale) await this.expire(d, "timeout");
      } catch (e) { log(`approval [${id}]: ${errName(e)}`); }
      finally { this.inflight.delete(id); }
    }
    // 对账：journal 说这条已经不在等了（轮次结束 / 别处答过），Decision 还挂着 pending → 收敛，免得界面上一直挂着
    for (const r of resolved) {
      const d = this.store.byRequestId(r.sessionId, r.requestId, r.runId);
      if (!d || d.state !== "pending" || this.inflight.has(d.id)) continue;
      if (r.runId && d.runId && d.runId !== r.runId) continue;
      const at = new Date(this.now()).toISOString();
      if (r.resolution === "turn-ended") this.commit({ ...d, state: "expired", outcome: { by: "timeout", choice: "deny", at, note: "turn-ended" } });
      else {
        let choice: "allow" | "deny" = "deny";
        try { const raw = commands.find((c) => c.commandId === r.answeredBy), input = raw ? new RunnerCommandJournal(this.dataRoot).readInput(raw) : undefined; if (input && JSON.parse(input)?.response === "allow") choice = "allow"; } catch { /* 读不到就按拒绝记，note 写明 */ }
        this.commit({ ...d, state: "decided", outcome: { by: "human", choice, at, note: "answered-outside" } });
      }
    }
    if (sweep && this.dataRoot === DATA) this.settleLegacyActions(pending);
    // 压实保留 journal 里仍在等的请求的 Decision：删掉了，下一轮它会被当成首见重新 intake、再发一次卡（评审第 6 条）
    if (sweep) { try { this.store.compact(this.now(), new Set(pending.map((p) => `${p.sessionId}\0${p.requestId}`))); } catch (e) { log(`decisions compact: ${errName(e)}`); } }
  }

  /** 为一次挂起审批确定稳定 Decision id：默认 `${taskId}:${requestId}`；若已被同会话其它 run 占用，切到 `${taskId}:${runId}:${requestId}` 避免跨 run 复用被旧记录吞掉。 */
  private resolveDecisionId(taskId: string, p: Pick<PendingApproval, "sessionId" | "runId" | "requestId">): { id: string; existing: Decision | null } {
    const byRun = this.store.byRequestId(p.sessionId, p.requestId, p.runId);
    if (byRun) return { id: byRun.id, existing: byRun };
    const baseId = decisionId(taskId, p.requestId);
    const prior = this.store.get(baseId);
    if (prior && prior.runId && p.runId && prior.runId !== p.runId) {
      const scopedId = decisionId(taskId, `${p.runId}:${p.requestId}`);
      return { id: scopedId, existing: this.store.get(scopedId) };
    }
    return { id: baseId, existing: prior };
  }

  /** 首见：判一次。能自动答 → 答 + decided；答不了（Runner 那边已经不在等）就什么也不记；其余 → pending + 可见性 */
  private async intake(p: PendingApproval, payload: unknown, s: SessionRecord, alreadyNotified = false, id?: string): Promise<void> {
    const { kind, subject, input } = subjectFromPayload(payload), taskId = taskIdOf(s), mode = approvalModeOf(s);
    const base0 = this.baseDecision(p, payload, s, id);
    let verdict = null;
    if (kind !== "question" && subject.toolName !== "unknown-tool" && mode !== "all-access") {
      try { verdict = await policyVerdict(payload, s, this.deps.policy?.conf ?? policyConfig(cfg.dispatch?.autoApprove, cfg.dashboard?.port), this.deps.policy?.lookups); }
      catch (e) { log(`approval policy [${taskId}:${p.requestId}]: ${errName(e)}`); /* 策略自己出错就当没开 */ }
    }
    const rule = mode === "ask" && kind !== "question" && verdict?.decision !== "ask" ? matchRule(taskId, subject.toolName, input, rulesFileFor(this.dataRoot)) : null;
    const j = judge({ kind, toolName: subject.toolName, mode, verdict, rule });
    const base: Decision = withRememberLimit({ ...base0, policy: j.policy, rememberLimit: undefined });
    if (j.auto) {
      const done = await this.autoAnswer(base, j.auto.by, payload, j.auto.rule);
      // gone 也要记一笔：不记的话 journal 里它还是 pending，每次 kick / sweep 都重跑策略（git rev-parse、gh pr view 20s）又 gone（评审第 7 条）
      if (done === "gone") this.markGone(base);
      if (done !== "fallback") return;
    }
    this.commit(base);
    this.startPrecheck(base);
    if (alreadyNotified) return;
    if (this.deps.onPending) this.deps.onPending(base); else if (this.dataRoot === DATA) defaultOnPending(base);
    void this.notifyPhone(base, false);
  }

  private baseDecision(p: PendingApproval, payload: unknown, s: SessionRecord, id?: string): Decision {
    const { kind, subject } = subjectFromPayload(payload), taskId = taskIdOf(s);
    return withRememberLimit({ id: id ?? decisionId(taskId, p.requestId), taskId, sessionId: p.sessionId, requestId: p.requestId, runId: p.runId, kind, subject, policy: null, state: "pending", requestedAt: p.at });
  }
  /** Runner 那边已经不在等了：收敛成 expired（note=gone），不再进判定链 */
  private markGone(d: Decision): void {
    this.commit({ ...d, state: "expired", outcome: { by: "timeout", choice: "deny", at: new Date(this.now()).toISOString(), note: "gone" } });
  }

  /** Kernel 替人答 allow。返回 done / gone（Runner 那边已经不在等）/ fallback（答失败，交给人） */
  private async autoAnswer(d: Decision, by: "policy" | "rule" | "all-access", payload: unknown, rule?: { id: string; scope: "session" | "global" }): Promise<"done" | "gone" | "fallback"> {
    try {
      await (await this.sessions(d.taskId)).respondApproval(d.sessionId, d.requestId, { allow: true });
    } catch (e) {
      if (notApproachable(e)) return "gone";
      log(`approval auto-${by} [${d.id}]: ${errName(e)}，改为人工审批`);
      return "fallback";
    }
    const key = auditKey(d.subject.toolName, (payload as any)?.input ?? {});
    if (by === "all-access") { const r = approvalRuleToRemember(payload); if (r) logApproveAll(d.taskId, d.requestId, r, this.dataRoot); }
    else logDecision({ taskId: d.taskId, requestId: d.requestId, toolName: d.subject.toolName, kind: key.kind, pattern: key.pattern, decision: "auto-allow", by, decisionId: d.id, ...(rule ? { ruleScope: rule.scope, ruleId: rule.id } : {}), detail: by === "policy" && d.policy ? `${d.policy.why} · ${d.subject.brief}` : d.subject.brief }, this.dataRoot);
    this.commit({ ...d, state: "decided", outcome: { by, choice: "allow", at: new Date(this.now()).toISOString() } });
    return "done";
  }

  private async expire(d: Decision, why: "timeout"): Promise<void> {
    try { await (await this.sessions(d.taskId)).respondApproval(d.sessionId, d.requestId, { allow: false, message: TIMEOUT_MESSAGE }); }
    catch (e) { if (!notApproachable(e)) { log(`approval timeout-deny [${d.id}]: ${errName(e)}`); return; /* 留 pending 下一轮重试 */ } }
    const key = auditKey(d.subject.toolName, d.subject.command !== undefined ? { command: d.subject.command } : {});
    logDecision({ taskId: d.taskId, requestId: d.requestId, toolName: d.subject.toolName, kind: key.kind, pattern: key.pattern, decision: "timeout", by: "system", decisionId: d.id, detail: d.subject.brief }, this.dataRoot);
    this.commit({ ...d, state: "expired", outcome: { by: why, choice: "deny", at: new Date(this.now()).toISOString() } });
    log(`approval: [${d.taskId}] ${d.requestId} 超 6 小时无人审批，兜底拒绝`);
  }

  private commit(d: Decision): Decision {
    const prev = this.store.get(d.id);
    // 「已通知手机」与预审是旁路写上去的：拿着旧快照收敛的（decide 在 await 之前读的 d）别把它们冲掉
    const carry = prev && prev.requestedAt === d.requestedAt ? { ...(prev.notified && !d.notified ? { notified: prev.notified } : {}), ...(prev.precheck && !d.precheck ? { precheck: prev.precheck } : {}) } : {};
    // 派生字段跟着 policy 走：判完 / 收敛时都重算一次，jsonl 里每一行都是完整快照
    const saved = this.store.append({ ...d, ...carry, rememberLimit: rememberLimitOf(d), risky: riskyOf({ ...d, rememberLimit: rememberLimitOf(d) }) });
    const visible = saved.state === "pending" || prev?.state === "pending" || saved.outcome?.by === "human";
    try { listener?.(saved, this.dataRoot, { visible }); } catch { /* 广播是观测通道，丢了不影响审批本身（规则 10） */ }
    return saved;
  }

  // ---------------- 人工作答：唯一入口 ----------------
  async decide(id: string, raw: { choice?: unknown; answer?: unknown; remember?: unknown }, via: DecisionVia = "api"): Promise<Decision> {
    const d = this.store.get(id);
    if (!d) throw new DecisionError("DECISION_NOT_FOUND", "审批不存在", 404);
    if (this.inflight.has(id)) throw new DecisionError("DECISION_IN_FLIGHT", "这条审批正在处理中，稍后再看结果", 409, d);
    const v = validateDecide(d, raw);
    this.inflight.add(id);
    if (d.kind === "signoff") {
      const signoffReason = v.choice === "deny" && typeof raw.answer === "string" ? raw.answer.trim() : "";
      try { return await this.decideSignoff(d, v.choice, v.answer, via, signoffReason); } finally { this.inflight.delete(id); }
    }
    try {
      try {
        await (await this.sessions(d.taskId)).respondApproval(d.sessionId, d.requestId, { ...v.response, ...(v.remember ? { remember: v.remember } : {}) });
      } catch (e) {
        if (!notApproachable(e)) throw e;
        // Runner 那边已经不在等了（轮次结束 / 被别处答过）：如实收敛并告诉调用方，不许回 ok
        const gone = this.commit({ ...d, state: "expired", outcome: { by: "timeout", choice: "deny", at: new Date(this.now()).toISOString(), note: "not-pending" } });
        throw new DecisionError("DECISION_ALREADY_SETTLED", "这条审批已经不在等待了（轮次已结束或已被处理）", 409, gone);
      }
      let ruleScope: "session" | "global" | undefined, ruleId: string | undefined;
      if (v.remember && v.ruleKey) {
        try { const rule = rememberRules(v.remember, d.taskId, v.ruleKeys ?? [v.ruleKey], v.ruleKey, rulesFileFor(this.dataRoot), { taskId: d.taskId, decisionId: d.id }); ruleScope = rule.scope; ruleId = rule.id; }
        catch (e) { log(`approval remember failed [${d.id}]: ${errName(e)}`); }
      }
      const key = v.ruleKey ?? auditKey(d.subject.toolName, d.subject.command !== undefined ? { command: d.subject.command } : {});
      logDecision({ taskId: d.taskId, requestId: d.requestId, toolName: d.subject.toolName, kind: key.kind, pattern: key.pattern, decision: v.choice === "allow" ? "allow" : "deny", by: "user", decisionId: d.id, via, ...(ruleScope ? { ruleScope, ruleId } : {}), ...(v.note ? { note: v.note } : {}), detail: v.choice === "answer" ? `回答：${String(v.answer).slice(0, 120)}` : d.subject.brief }, this.dataRoot);
      const outcome: DecisionOutcome = { by: "human", choice: v.choice, at: new Date(this.now()).toISOString(), via, ...(v.answer !== undefined && v.choice === "answer" ? { answer: v.answer } : {}), ...(v.remember && ruleId ? { remember: v.remember } : {}), ...(v.note ? { note: v.note } : {}) };
      const decided = this.commit({ ...d, state: "decided", outcome });
      // 拒绝时带的理由进决定记录（notices.ts），agent 下一轮开头再读到一次：这一轮的拒绝消息只活在被拒的那次工具调用里，
      // 轮次结束、压缩、接力之后它就看不到了。提问的「跳过」不算拒绝，不带
      const reason = v.choice === "deny" && d.kind !== "question" && typeof raw.answer === "string" ? raw.answer.trim() : "";
      if (reason) recordNotice({ id: `deny:${d.id}`, taskId: d.taskId, sessionId: d.sessionId, kind: "deny-reason", decisionId: d.id, source: via, text: `用户在 ${noticeTime(this.now())} 拒绝了「${d.subject.brief.slice(0, 120)}」，理由：${reason.slice(0, 500)}` }, this.dataRoot);
      if (this.dataRoot === DATA) void import("../../actions.ts").then((m) => m.resolveActionExact(`perm:${d.id}`, v.choice === "allow" ? "approved" : v.choice === "answer" ? "answered" : "denied")).catch(() => {});
      return decided;
    } finally { this.inflight.delete(id); }
  }

  /** 旧形状（/api/dev/decision、飞书卡）：{allow, message, remember} + taskId/requestId。
   *  Runner 会话：换算成 decide；没有 Decision 先跑一轮判定链（可能就此被策略答掉 → 409 如实告知）。
   *  legacy 会话（mode=off）没有 Decision，原样交给 legacy 引擎——它自己有审批状态机和审计。 */
  async decideLegacy(taskOrSessionId: string, requestId: string, body: { allow: boolean; message?: string; remember?: RememberChoice | null }, via: DecisionVia): Promise<Decision | null> {
    const repo = await this.repo();
    let s: SessionRecord | null = null; try { s = repo.getByTaskId(taskOrSessionId) ?? repo.getById(taskOrSessionId); } catch { s = null; }
    const { effectiveSessionMode } = await import("../../session-service.ts");
    if (!s || effectiveSessionMode(taskOrSessionId, this.dataRoot) !== "runner") {
      await (await this.sessions(taskOrSessionId)).respondApproval(taskOrSessionId, requestId, { allow: body.allow, ...(body.message ? { message: body.message } : {}), remember: body.remember ?? null });
      return null;
    }
    const find = () => this.store.byRequestId(s!.id, requestId) ?? this.store.get(decisionId(taskIdOf(s!), requestId));
    let d = find();
    if (!d) { await this.onRequested(); d = find(); }
    if (!d) throw new DecisionError("DECISION_NOT_FOUND", "审批请求不存在或已经处理", 404);
    const choice = d.kind === "question" ? (body.allow ? "allow" : body.message ? "answer" : "deny") : body.allow ? "allow" : "deny";
    return this.decide(d.id, { choice, ...(body.message ? { answer: body.message } : {}), remember: body.remember ?? null }, via);
  }

  // ---------------- 档位 ----------------
  /** 切会话档位。all-access 走 setAccess(full-access)（那一步会顺手放行本轮挂着的工具审批）；离开 all-access 恢复 workspace；
   *  ask / never 只改会话记录。切回 ask 时，策略本来就放行、只因 never 才挂着的那些当场按策略答掉。 */
  async setMode(taskOrSessionId: string, mode: ApprovalMode): Promise<{ mode: ApprovalMode; approved: number; providerId?: string; running?: boolean }> {
    const repo = await this.repo();
    const s = repo.getByTaskId(taskOrSessionId) ?? repo.getById(taskOrSessionId);
    if (!s) throw new DecisionError("SESSION_NOT_FOUND", `Session 不存在: ${taskOrSessionId}`, 404);
    const current = approvalModeOf(s), svc = await this.sessions(taskOrSessionId);
    let approved = 0, receipt: any = null;
    if (mode === "all-access") {
      if (current !== "all-access") { receipt = await svc.setAccess(taskOrSessionId, "full-access"); approved = receipt?.approved ?? 0; }
      return { mode, approved, ...(receipt ? { providerId: receipt.providerId, running: receipt.running } : {}) };
    }
    if (current === "all-access") receipt = await svc.setAccess(taskOrSessionId, "workspace");
    repo.updateGrants(s.id, { approvalMode: mode === "never" ? "never" : null });
    if (mode === "ask") {
      for (const d of this.list({ state: "pending" }).filter((x) => x.sessionId === s.id && x.policy?.verdict === "allow" && x.kind !== "question")) {
        if (this.inflight.has(d.id)) continue;
        this.inflight.add(d.id);
        try { if (await this.autoAnswer(d, "policy", { input: d.subject.command !== undefined ? { command: d.subject.command } : {} }) === "done") approved++; }
        finally { this.inflight.delete(d.id); }
      }
    }
    return { mode, approved, ...(receipt ? { providerId: receipt.providerId, running: receipt.running } : {}) };
  }

  /** 会话切到 all-access 那一刻（KernelSessionService.setAccess 调）：本轮挂着的工具审批当场放行，提问留给人。返回放行条数 */
  async settleAllAccess(svc: Pick<SessionService, "respondApproval">, sessionId: string, taskId: string): Promise<number> {
    const { RunnerCommandJournal, RunnerEventJournal } = await import("../../runner/journals.ts");
    const journal = new RunnerEventJournal(this.dataRoot);
    let approved = 0;
    for (const p of classifyApprovals(journal.readStrict(), new RunnerCommandJournal(this.dataRoot).readStrict(), this.now()).pending) {
      if (p.sessionId !== sessionId) continue;
      let payload: unknown = null; try { const raw = journal.readPayload(p.event as any); payload = raw ? JSON.parse(raw) : null; } catch { /* 读不出来：留给人 */ }
      const remembered = approvalRuleToRemember(payload);
      if (!remembered) continue;
      const { id, existing: prior } = this.resolveDecisionId(taskId, p);
      if (this.inflight.has(id)) continue;
      this.inflight.add(id);
      try {
        await svc.respondApproval(sessionId, p.requestId, { allow: true });
        logApproveAll(taskId, p.requestId, remembered, this.dataRoot);
        const { kind, subject } = subjectFromPayload(payload);
        const base: Decision = prior ?? withRememberLimit({ id, taskId, sessionId, requestId: p.requestId, runId: p.runId, kind, subject, policy: null, state: "pending", requestedAt: p.at });
        if (base.state === "pending") this.commit({ ...base, state: "decided", outcome: { by: "all-access", choice: "allow", at: new Date(this.now()).toISOString() } });
        approved++;
      } catch (e) { if (!notApproachable(e)) log(`approval all-access [${id}]: ${errName(e)}`); }
      finally { this.inflight.delete(id); }
    }
    return approved;
  }

  // ---------------- 已通知手机（DESIGN.md §9.8） ----------------
  private phone(): PhoneNotifier | null { return this.deps.phone ?? (this.dataRoot === DATA ? larkPhone : null); }
  /** 本进程里已经补发过（或正在补发）提醒的：每条最多一次，飞书关着 / 发失败也不每分钟重试刷屏 */
  private readonly reminded = new Set<string>();
  /** 发一张卡；飞书真的收下了才写 notified（visible → SSE）。回来时已经收敛 / 已经写过的不再写 */
  private async notifyPhone(d: Decision, reminder: boolean): Promise<boolean> {
    const phone = this.phone();
    if (!phone) return false;
    // 拍板的来源（evolve / routine / 扩展）自己会通知；刚出现时不再发第二张，等 10 分钟还没人理才补发提醒
    if (d.kind === "signoff" && !reminder) return false;
    let ok = false;
    try { ok = !!(await phone.send(d, { reminder })).ok; } catch (e) { log(`approval phone [${d.id}]: ${errName(e)}`); }
    if (!ok) return false;
    const cur = this.store.get(d.id);
    if (!cur || cur.state !== "pending" || cur.notified || cur.requestedAt !== d.requestedAt) return false;
    this.commit({ ...cur, notified: { phone: new Date(this.now()).toISOString(), via: "lark", ...(reminder ? { reminder: true as const } : {}) } });
    return true;
  }
  /** sweep：pending 超过 10 分钟、还没通知到手机的（飞书关着 / 第一次没发出 / 被静默）补发一次带深链的提醒卡 */
  private async remindStale(): Promise<void> {
    if (!this.phone()) return;
    const now = this.now();
    for (const d of this.store.list()) {
      if (d.state !== "pending" || d.notified || this.reminded.has(d.id)) continue;
      if (now - (Date.parse(d.requestedAt) || now) < REMIND_AFTER_MS) continue;
      this.reminded.add(d.id);
      await this.notifyPhone(d, true);
    }
  }

  // ---------------- Codex 预审（precheck.ts：只是参考，绝不自动放行或拒绝） ----------------
  private readonly prechecked = new Set<string>();
  private readonly limiter = createLimiter(PRECHECK_CONCURRENCY);
  private precheckOn(): boolean {
    const p = this.deps.precheck;
    if (p?.enabled) return p.enabled();
    if (!p && this.dataRoot !== DATA) return false;
    return (cfg as any).approval?.precheck?.enabled ?? false;
  }
  /** 起一次预审（异步，不阻塞判定链）。结果只写 Decision.precheck 给人看——这里没有、也绝不能有任何据此 respondApproval 的代码 */
  startPrecheck(d: Decision): Promise<void> | null {
    if (!precheckable(d) || this.prechecked.has(d.id) || d.precheck || !this.precheckOn()) return null;
    this.prechecked.add(d.id);
    return this.limiter.run(() => this.runPrecheck(d)).catch((e) => log(`approval precheck [${d.id}]: ${errName(e)}`));
  }
  private async runPrecheck(d: Decision): Promise<void> {
    const p = this.deps.precheck ?? {};
    // 排队期间已经答掉的不再起进程
    if (this.store.get(d.id)?.state !== "pending") return;
    const conf = (cfg as any).approval?.precheck ?? {};
    const sec = Number(p.timeoutSec ? p.timeoutSec() : conf.timeoutSec) || PRECHECK_TIMEOUT_SEC_DEFAULT;
    const bin = p.bin ? p.bin() : (cfg as any).llm?.codexBin || "codex";
    const cwd = await (p.cwdOf ?? ((x: Decision) => this.cwdOf(x)))(d);
    const exec: PrecheckExec = p.exec ?? execCodex;
    const at = () => new Date(this.now()).toISOString();
    let result;
    try {
      const r = await exec({ bin, argv: precheckArgv(bin, cwd), cwd, input: precheckPrompt(d, cwd), timeoutMs: sec * 1000 });
      result = r.timedOut || r.code === 124 ? { by: "codex" as const, error: `超过 ${sec} 秒没回`, at: at() }
        : r.code !== 0 ? { by: "codex" as const, error: `codex 退出码 ${r.code}`, at: at() }
        : parsePrecheck(r.stdout, at());
    } catch (e) { result = { by: "codex" as const, error: `没跑起来：${errName(e)}`, at: at() }; }
    // 回来时已经收敛（人答了 / 超时 / 轮次结束）：丢掉，不写
    const cur = this.store.get(d.id);
    if (!cur || cur.state !== "pending" || cur.requestedAt !== d.requestedAt) return;
    this.commit({ ...cur, precheck: result });
  }
  private async cwdOf(d: Decision): Promise<string> {
    const { existsSync } = await import("fs");
    try { const s = (await this.repo()).getById(d.sessionId); if (s?.cwd && existsSync(s.cwd)) return s.cwd; } catch { /* 查不到就用 daemon 的 cwd */ }
    return process.cwd();
  }

  // ---------------- 拍板（signoff.ts：带选项的决策卡桥进坞） ----------------
  private actionPort(): SignoffActionPort | null { return this.deps.actions ?? (this.dataRoot === DATA ? defaultActionPort : null); }
  private async sessionFor(taskId: string): Promise<string> {
    try {
      if (this.deps.sessionOfTask) return (await this.deps.sessionOfTask(taskId)) || taskId;
      return (await this.repo()).getByTaskId(taskId)?.id || taskId;
    } catch { return taskId; }
  }
  /** 一条 Action 变了（actions.ts 监听器 / sweep 对账）：可桥接且还开着 → 保证有一条 pending 拍板；在坞外被收掉 → Decision 跟着收敛 */
  async syncAction(a: SignoffAction): Promise<void> {
    if (!bridgeable(a)) return;
    const id = signoffId(a.ref.task_id, a.id);
    // 正在坞里作答（decideSignoff 自己会收敛它）：别和它抢
    if (this.inflight.has(id)) return;
    const sessionId = await this.sessionFor(a.ref.task_id);
    if (this.inflight.has(id)) return;
    const d = this.store.get(id), live = a.state === "open" || a.state === "snoozed" || a.state === "processing";
    if (live) {
      // 新的；或上一轮已收敛、Action 又被来源复活（updatedAt 晚于收敛时刻）→ 新一轮 pending
      if (!d || (d.state !== "pending" && a.updatedAt > (d.outcome?.at ?? d.requestedAt))) {
        const next = signoffFromAction(a, sessionId, d ? a.updatedAt : a.createdAt);
        this.commit(next);
        void this.notifyPhone(next, false);
      } else if (d.state === "pending" && signoffSubjectChanged(d, a)) {
        const fresh = signoffFromAction(a, d.sessionId, d.requestedAt);
        this.commit({ ...d, subject: fresh.subject, gate: fresh.gate });
      }
      return;
    }
    if (d) {
      const settled = settleFromAction(d, a, a.updatedAt || new Date(this.now()).toISOString());
      if (settled) {
        const saved = this.commit(settled);
        try { recordSignoffReceiptIfNeeded(saved, this.dataRoot); } catch { /* 容错 */ }
      }
    }
  }
  /** sweep 对账：daemon 重启、别的进程改了 actions.json、监听器没挂上时漏掉的，都在这里补齐 */
  private async reconcileSignoffs(): Promise<void> {
    const port = this.actionPort();
    if (!port) return;
    let actions: SignoffAction[];
    try { actions = await port.list(); } catch (e) { log(`approval signoff list: ${errName(e)}`); return; }
    const byId = new Map(actions.map((a) => [a.id, a]));
    for (const a of actions) { try { await this.syncAction(a); } catch (e) { log(`approval signoff [${a.id}]: ${errName(e)}`); } }
    const at = new Date(this.now()).toISOString();
    for (const d of this.store.list()) {
      if (d.kind !== "signoff" || d.state !== "pending" || this.inflight.has(d.id)) continue;
      const actionId = actionIdOf(d);
      if (actionId && byId.has(actionId)) continue;
      const settled = settleFromAction(d, null, at);
      if (settled) this.commit(settled);
    }
  }
  /** 拍板作答：answer → 与 /api/actions/choose 同一条路（记 notice、回调扩展、关卡）；deny → 搁置（Action 置 dismissed，可附理由）。不走 respondApproval */
  private async decideSignoff(d: Decision, choice: "allow" | "deny" | "answer", answer: string | undefined, via: DecisionVia, denyReason = ""): Promise<Decision> {
    const port = this.actionPort();
    if (!port) throw new DecisionError("SIGNOFF_UNAVAILABLE", "这条拍板背后的行动卡读不到", 503);
    const actionId = actionIdOf(d) ?? "", at = () => new Date(this.now()).toISOString();
    const a = (await port.list()).find((x) => x.id === actionId) ?? null;
    const outside = settleFromAction(d, a, at());
    // 已经在别处（今日页 / 扩展 / 来源）收掉了：如实收敛并 409，不回 ok
    if (outside) { const gone = this.commit(outside); throw new DecisionError("DECISION_ALREADY_SETTLED", "这张卡已经在别处处理过了", 409, gone); }
    if (choice === "answer") {
      const r = await port.choose(actionId, String(answer), via);
      if (r.status === 409) {
        const now = (await port.list()).find((x) => x.id === actionId) ?? null;
        // 卡还开着：409 是选项处理器没做成（「流水线没有停着」之类，action-choice.ts），不是别处收掉了——留 pending，走下面的 CHOOSE_FAILED
        const settled = settleFromAction(d, now, at());
        if (settled) throw new DecisionError("DECISION_ALREADY_SETTLED", r.body.msg || "这张卡已经处理过了", 409, this.commit(settled));
      }
      // 扩展没收下（502）/ 处理器没做成（它给的状态码）/ 没记下来（500）/ 选项对不上（400）：Decision 留 pending，原因原样给人
      if (r.status !== 200) throw new DecisionError("SIGNOFF_CHOOSE_FAILED", r.body.msg || "没选上", r.status >= 400 ? r.status : 502, d);
    } else if (!port.shelve(actionId)) {
      const gone = this.commit({ ...d, state: "expired", outcome: { by: "timeout", choice: "deny", at: at(), note: "action-gone" } });
      throw new DecisionError("DECISION_ALREADY_SETTLED", "这张卡已经不在了", 409, gone);
    }
    const reason = choice === "deny" ? denyReason.trim() : "";
    const decided = this.commit({ ...d, state: "decided", outcome: { by: "human", choice, ...(choice === "answer" ? { answer } : reason ? { answer: reason } : {}), at: at(), via } });
    try { recordSignoffReceiptIfNeeded(decided, this.dataRoot); } catch { /* 容错 */ }
    if (reason) recordNotice({ id: `deny:${d.id}`, taskId: d.taskId, sessionId: d.sessionId, kind: "deny-reason", decisionId: d.id, source: via, text: `用户在 ${noticeTime(this.now())} 搁置了「${d.subject.brief.slice(0, 120)}」，理由：${reason.slice(0, 500)}` }, this.dataRoot);
    return decided;
  }

  /** sweep 的附加三步（与 journal 无关，journal 读不到也要跑）：拍板对账 → 补发提醒 → 补起预审（重启后） */
  private async sweepExtras(): Promise<void> {
    try { await this.reconcileSignoffs(); } catch (e) { log(`approval signoff sweep: ${errName(e)}`); }
    try { await this.remindStale(); } catch (e) { log(`approval remind: ${errName(e)}`); }
    for (const d of this.store.list()) this.startPrecheck(d);
  }

  /** 升级前旧代码开过的 `perm:` Action：对应的审批收敛了就一并收掉（approval-sweep.json 里记着开过哪些） */
  private settleLegacyActions(pending: PendingApproval[]): void {
    void (async () => {
      const { existsSync, renameSync, writeFileSync } = await import("fs");
      const file = join(this.dataRoot, "kernel", "approval-sweep.json");
      if (!existsSync(file)) return;
      let state: { notified?: Record<string, { taskId: string }> } = {};
      try { state = JSON.parse(readFileSync(file, "utf8")); } catch { return; }
      const notified = state.notified ?? {};
      if (!Object.keys(notified).length) return;
      const live = new Set(pending.map((p) => `${p.sessionId}:${p.requestId}`)), { resolveActionExact } = await import("../../actions.ts");
      const knownSessions = new Set([...pending.map((p) => p.sessionId), ...this.store.list().map((d) => d.sessionId)]);
      let dirty = false;
      for (const [key, entry] of Object.entries(notified)) {
        const { sessionId, requestId } = splitLegacyKey(key, knownSessions);
        const d = this.store.byRequestId(sessionId, requestId);
        if (live.has(key) && (!d || d.state === "pending")) continue;
        resolveActionExact(`perm:${entry.taskId}:${requestId}`, d?.outcome?.choice === "allow" ? "approved" : d?.state === "expired" ? "timeout" : "answered");
        delete notified[key]; dirty = true;
      }
      if (dirty) { const tmp = `${file}.${process.pid}.tmp`; writeFileSync(tmp, JSON.stringify({ notified }, null, 2), { mode: 0o600 }); renameSync(tmp, file); }
    })().catch((e) => log(`approval legacy actions: ${errName(e)}`));
  }
}

function legacyNotifiedKeys(dataRoot: string): Set<string> {
  try { const raw = JSON.parse(readFileSync(join(dataRoot, "kernel", "approval-sweep.json"), "utf8")); return new Set(Object.keys(raw?.notified ?? {})); } catch { return new Set(); }
}

/** 旧 approval-sweep.json 的键是 `${sessionId}:${requestId}` 拼起来的（旧代码写的，格式改不了）。requestId 自己可能带冒号，
 *  按最后一个冒号切会切错（评审第 14 条）：优先取前缀是已知会话 id 的那种切法，都不是就按第一个冒号（会话 id 不含冒号） */
export function splitLegacyKey(key: string, knownSessions: ReadonlySet<string>): { sessionId: string; requestId: string } {
  for (let i = key.indexOf(":"); i >= 0; i = key.indexOf(":", i + 1)) if (knownSessions.has(key.slice(0, i))) return { sessionId: key.slice(0, i), requestId: key.slice(i + 1) };
  const i = key.indexOf(":");
  return i < 0 ? { sessionId: key, requestId: "" } : { sessionId: key.slice(0, i), requestId: key.slice(i + 1) };
}

/** 解析一条待审批/拍板 Decision 的精确站内跳转目标：
 *  - org-main 主会话审批 → 映射到对应主助手事卡 `as:<threadId>`（否则主助手首页 `assistant`），避免跳到隐藏的底层 org-main 任务；
 *  - 协作室任务或协作室决策卡 → 映射到 `room:<roomId>`；
 *  - 普通任务 → 映射到 `taskId`（并附带 `sessionId` 与 `decisionId`）。 */
export async function resolveDecisionNotifyTarget(
  d: Pick<Decision, "id" | "taskId" | "sessionId" | "actionId">,
  dataRoot = DATA,
): Promise<{ route: string; itemId: string; taskId?: string; sessionId?: string; threadId?: string; roomId?: string; decisionId: string }> {
  const { assistantCardRoute, roomRoute, taskRoute } = await import("../../notify-target.ts");
  const roomFromAction = typeof d.actionId === "string"
    ? /^room-(?:plan|qa|halt|choice):([^:]+)/.exec(d.actionId)?.[1]
    : undefined;
  let task: import("../../dispatch.ts").WorkTask | undefined;
  try {
    const { loadTasks } = await import("../../dispatch.ts");
    task = loadTasks().find((t) => t.id === d.taskId);
  } catch { /* 测试或无 tasks.json 时回退到 d.taskId */ }

  if (task?.kind === "org-main") {
    let threadId = task.orgCardKey?.trim() || "";
    if (!threadId && d.sessionId) {
      try {
        const [{ userMsgIdOf }, { readThread, resolveThreadRoot }, { SessionRunnerBridgeStore }] = await Promise.all([
          import("../../org-main.ts"),
          import("../../assistant.ts"),
          import("../sessions/bridge-store.ts"),
        ]);
        const msgId = userMsgIdOf(new SessionRunnerBridgeStore(dataRoot).list(d.sessionId));
        if (msgId) threadId = resolveThreadRoot(readThread(dataRoot), msgId) ?? msgId;
      } catch { /* 容错：回退主助手首页 */ }
    }
    const itemId = threadId ? `as:${threadId}` : "assistant";
    return {
      route: threadId ? assistantCardRoute(threadId) : "/?tab=work&item=assistant",
      itemId,
      sessionId: d.sessionId,
      ...(threadId ? { threadId } : {}),
      decisionId: d.id,
    };
  }

  const roomId = task?.roomId || roomFromAction;
  if (roomId) {
    return {
      route: roomRoute(roomId),
      itemId: `room:${roomId}`,
      roomId,
      taskId: d.taskId,
      sessionId: d.sessionId,
      decisionId: d.id,
    };
  }

  return {
    route: taskRoute(d.taskId),
    itemId: d.taskId,
    taskId: d.taskId,
    sessionId: d.sessionId,
    decisionId: d.id,
  };
}

/** 真要问人：横幅一次（pending 只写一次，所以天然不重发）。飞书互动卡走 notifyPhone（发成功才记「已通知手机」） */
function defaultOnPending(d: Decision): void {
  const why = d.policy?.verdict === "ask" ? `\n为什么问你：${d.policy.why}` : "";
  void Promise.all([import("../../notify.ts"), resolveDecisionNotifyTarget(d, DATA)])
    .then(([m, target]) => m.notify(
      `🔐 任务 [${d.taskId}] ${d.kind === "question" ? "提问" : "等待审批"}\n${d.subject.brief}${why}`,
      {
        source: "dispatch",
        level: "fyi",
        key: `approval:${d.id}`,
        route: target.route,
        ...(target.taskId ? { taskId: target.taskId } : {}),
        ...(target.sessionId ? { sessionId: target.sessionId } : {}),
        ...(target.threadId ? { threadId: target.threadId } : {}),
        ...(target.roomId ? { roomId: target.roomId } : {}),
        decisionId: target.decisionId,
      },
    ))
    .catch(() => {});
}

/** 默认的手机通知：飞书互动卡。卡片正文带上策略为什么问你；reminder = 10 分钟补发的那张（深链指向那件事） */
const larkPhone: PhoneNotifier = {
  async send(d, { reminder }) {
    const [m, target] = await Promise.all([import("../../lark-cards.ts"), resolveDecisionNotifyTarget(d, DATA)]);
    const opts = { reminder, ...(target.itemId !== d.taskId ? { itemId: target.itemId } : {}) };
    if (d.kind === "signoff") return m.sendSignoffCard(d.taskId, d.subject.brief, d.subject.question ?? "", (d.subject.options ?? []).map((o) => o.label), opts);
    if (d.kind === "question") return m.sendQuestionCard(d.taskId, d.requestId, d.subject.question || d.subject.brief, (d.subject.options ?? []).map((o) => o.label), opts);
    return m.sendPermCard(d.taskId, d.requestId, d.subject.brief, d.policy?.verdict === "ask" ? d.policy.why : undefined, opts);
  },
};

/** 默认的拍板 Action 端口：actions.ts（叶子）+ action-choice.ts（/api/actions/choose 同一条路），都懒加载。
 *  list 一定等模块载入再读——拿空列表去对账会把所有 pending 拍板当成「卡不见了」收掉 */
let actionsMod: typeof import("../../actions.ts") | null = null;
const loadActions = async () => (actionsMod ??= await import("../../actions.ts"));
const defaultActionPort: SignoffActionPort = {
  list: async () => (await loadActions()).listActions(true),
  async choose(actionId, option, via) {
    const { chooseActionOption } = await import("../../action-choice.ts");
    return chooseActionOption({ id: actionId, option, source: via });
  },
  shelve: (actionId) => !!actionsMod && actionsMod.setActionState(actionId, "dismissed"),   // decideSignoff 先 await 过 list，模块已载入
};

/** 真跑 codex：util.run 超时会杀进程并回 124 */
const execCodex: PrecheckExec = async (a) => {
  const { run } = await import("../../util.ts");
  const r = await run(a.argv, { cwd: a.cwd, input: a.input, timeoutMs: a.timeoutMs, env: { DISABLE_OMC: "1" } });
  return { code: r.code, stdout: r.stdout, stderr: r.stderr };
};

const services = new Map<string, ApprovalService>();
/** 每个数据根一个单例（inflight 守卫要跨调用方共享）。deps 只在首次创建时生效；测试直接 new */
export function approvalService(dataRoot = DATA, deps?: ApprovalDeps): ApprovalService {
  let s = services.get(dataRoot);
  if (!s) { s = new ApprovalService(dataRoot, deps); services.set(dataRoot, s); if (dataRoot === DATA && !deps?.actions && process.env.NODE_ENV !== "test") installSignoffBridge(s); }
  return s;
}

/** DATA 根的单例一建好就订阅 actions.ts：拍板卡一开 / 一收，坞里当场跟上（sweep 每 60s 再对账一次兜底）。
 *  依赖方向：kernel → actions.ts（懒加载）；actions.ts 只认识一个回调，不认识内核 */
function installSignoffBridge(s: ApprovalService): void {
  void import("../../actions.ts").then((m) => {
    actionsMod = m;
    m.onActionChanged((a) => { void s.syncAction(a).catch((e) => log(`approval signoff [${a.id}]: ${errName(e)}`)); });
  }).catch((e) => log(`approval signoff bridge: ${errName(e)}`));
}

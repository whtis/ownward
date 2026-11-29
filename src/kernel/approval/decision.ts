// 审批的唯一模型：一条 Decision = Runner 发来的一次 approval-requested（工具 / Bash / 提问）从出现到收敛的全过程。
// 这里只放类型与纯函数（判定链、折叠、人工作答的校验），IO 在 store.ts / service.ts。
//
// 为什么要它：V2 里同一条审批散在五处（看板、会话列表、今日页 Action、横幅、飞书卡），策略在 sweep 里事后作答，
// 列表先闪「待批准」再消失；谁答的、为什么问人，只有审计流里一行字。收成一个模型之后：
//   策略 / 规则 / 档位先判（judge），能自动答的直接答、不进 pending；只有真要问人的才成为 pending Decision，
//   所有界面都从它投影；人工作答只有 ApprovalService.decide 一个入口（validateDecide 是它的纯校验）。
import type { PolicyVerdict } from "../../approval-policy.ts";
import { isHighRiskPattern, isRiskyPattern, normalizeRemember, patternFor, patternsFor, rememberLimit as rememberLimitFor, type ApprovalRule, type RememberChoice } from "../../approval.ts";

export type ApprovalMode = "ask" | "never" | "all-access";
/** signoff = 拍板：从 Action{kind:"decide", options} 桥接来的人工门（signoff.ts），不来自 Runner */
export type DecisionKind = "tool" | "bash" | "question" | "signoff";
/** 这条 Decision 从哪来：runner = Runner 的 approval-requested；action = 带选项的决策卡（Action）桥接。升级前的老行读出来补 runner */
export type DecisionOrigin = "runner" | "action";
/** 拍板是哪道门：evolve 上线 / routine 草稿写入 / memory 候选合并 / vet 方案论证 / 其它（外接扩展开的决策卡等） */
export type SignoffGate = "evolve" | "routine" | "memory" | "vet" | "other";
export type DecisionState = "pending" | "decided" | "expired";
export type DecisionChoice = "allow" | "deny" | "answer";
export type DecisionVia = "web" | "lark" | "mobile" | "api";
export type DecisionBy = "policy" | "rule" | "human" | "timeout" | "all-access";
/** 卡上「记住…」能放到多宽：none = 不能记（提问 / 策略已判定 / 归纳不出规则键）；session = 高危只许本任务；any = 三档都行 */
export type RememberLimit = "none" | "session" | "any";

export interface DecisionSubject {
  toolName: string;
  command?: string;
  brief: string;
  question?: string;
  options?: { label: string; description?: string }[];
  multiSelect?: boolean;
}
export interface DecisionPolicy { verdict: "allow" | "ask" | "deny"; why: string }
export interface DecisionOutcome {
  by: DecisionBy;
  choice: DecisionChoice;
  answer?: string;
  remember?: RememberChoice;
  at: string;
  via?: DecisionVia;
  /** 旁注：remember-ignored（策略本来就放行，不记规则）/ turn-ended（轮次先结束了）/ answered-outside / not-pending */
  note?: string;
}
export interface Decision {
  /** 稳定 id：`${taskId}:${requestId}`（与旧 Action 的 `perm:${taskId}:${requestId}` 同一身份） */
  id: string;
  taskId: string;
  sessionId: string;
  requestId: string;
  runId: string;
  kind: DecisionKind;
  subject: DecisionSubject;
  /** Kernel 策略的判断，卡上显示 why；策略没开 / 提问 / 全部放行时是 null */
  policy: DecisionPolicy | null;
  state: DecisionState;
  requestedAt: string;
  outcome?: DecisionOutcome;
  /** 来源；DecisionInput 可省，进 store 时补 runner（老行 fold 时也补） */
  origin: DecisionOrigin;
  /** 只有 signoff：桥接的 Action id（requestId = `action:${actionId}`）与是哪道门 */
  actionId?: string;
  gate?: SignoffGate;
  /** 飞书卡**真正发出成功**才写：什么时候、通过什么渠道通知到了手机；reminder = 等了 10 分钟后补发的那一张（每条最多一次） */
  notified?: DecisionNotified;
  /** Codex 只读预审（precheck.ts）：只是给人看的参考，**绝不据此自动放行或拒绝**。只有 bash / tool、开关开着时才可能有 */
  precheck?: DecisionPrecheck;
  /** 由 kind / subject / policy 推出的派生字段，每次 commit 重算、读旧行时补齐：三端的审批卡与胶囊条都直接用它，不必再读会话 DTO 的 pending[] */
  rememberLimit: RememberLimit;
  /** 派生：高危——命令任一段命中风险键表（git push / sudo / rm -rf / kill …，与会话 DTO pending[].remember.risky 同一张表）或只能记到本任务。
   *  桌面坞的「高危」芯片、手机胶囊条「能不能一键批准」都读它（W8 E 线实测：桌面标高危、手机却给一键，就是因为各算各的） */
  risky: boolean;
}
export interface DecisionNotified { phone: string; via: "lark"; reminder?: true }
export type DecisionPrecheck =
  | { by: "codex"; model?: string; risk: "low" | "medium" | "high"; summary: string; concerns?: string[]; at: string }
  | { by: "codex"; error: string; at: string };
/** 还没算 rememberLimit / origin 的 Decision（新建 / 测试夹具）：进 store 时补齐 */
export type DecisionInput = Omit<Decision, "rememberLimit" | "origin" | "risky"> & { rememberLimit?: RememberLimit; origin?: DecisionOrigin; risky?: boolean };
/** 和会话 DTO pending[] 的 rememberLimit 同一条规则（规则 12：一处算，各端读） */
export function rememberLimitOf(d: Pick<DecisionInput, "kind" | "subject" | "policy">): RememberLimit {
  // 拍板（四道人工门之一）没有任何「记住」：每次都要人亲手点（AGENTS.md 红线 4）
  // 策略判问是人工门，规则不能覆盖；提供「记住」只会存下永远不能放行这类请求的授权。
  if (d.kind === "question" || d.kind === "signoff" || d.policy) return "none";
  const toolName = String(d.subject?.toolName ?? ""), command = d.subject?.command;
  return rememberLimitFor(toolName, command !== undefined ? { command } : {});
}
/** 高危与否也一处算（规则 12）：提问 / 拍板不是命令 → false；否则 rememberLimit=session 或命令任一段命中风险键表 → true */
export function riskyOf(d: Pick<DecisionInput, "kind" | "subject" | "policy" | "rememberLimit">): boolean {
  if (d.kind === "question" || d.kind === "signoff") return false;
  if ((d.rememberLimit ?? rememberLimitOf(d)) === "session") return true;
  const toolName = String(d.subject?.toolName ?? ""), command = d.subject?.command;
  const keys = patternsFor(toolName, command !== undefined ? { command } : {});
  return !!keys?.some((k) => isRiskyPattern(k.kind, k.pattern));
}
export function withRememberLimit(d: DecisionInput): Decision {
  const rememberLimit = rememberLimitOf(d);
  return { ...d, origin: d.origin ?? (d.kind === "signoff" ? "action" : "runner"), rememberLimit, risky: d.risky ?? riskyOf({ ...d, rememberLimit }) };
}

export const decisionId = (taskId: string, requestId: string): string => `${taskId}:${requestId}`;

/** 会话档位：all-access = CLI 级放行（set-access full，Runner 不再发审批）；never = 每条都问人；缺省 ask */
export function approvalModeOf(record: { access?: string; approvalMode?: string } | null | undefined): ApprovalMode {
  if (record?.access === "full-access" || record?.access === "bypass") return "all-access";
  return record?.approvalMode === "never" ? "never" : "ask";
}
export function parseApprovalMode(v: unknown): ApprovalMode | null { return v === "ask" || v === "never" || v === "all-access" ? v : null; }

const clip = (s: string, n: number) => s.replace(/\s+/g, " ").trim().slice(0, n);
function toolBrief(input: any): string {
  if (!input || typeof input !== "object") return "";
  const v = input.command || input.file_path || input.path || input.pattern || input.prompt || input.description || input.query || input.url || input.toolSummary || "";
  return clip(String(v), 160);
}

/** Runner 的审批载荷（{kind:"question"|"tool",…}）→ Decision 的 kind / subject；工具调用顺带给出原始 input（判策略、记规则用） */
export function subjectFromPayload(payload: unknown): { kind: DecisionKind; subject: DecisionSubject; input: any } {
  const p = payload as any;
  if (p?.kind === "question") {
    const question = typeof p.question === "string" && p.question ? p.question : "agent 有问题要问";
    const options = (Array.isArray(p.options) ? p.options : [])
      .map((o: unknown) => typeof o === "string" ? { label: o } : o && typeof (o as any).label === "string" ? { label: (o as any).label, ...(typeof (o as any).description === "string" ? { description: (o as any).description } : {}) } : null)
      .filter((o: any): o is { label: string; description?: string } => !!o && !!o.label).slice(0, 20);
    return { kind: "question", input: {}, subject: { toolName: "AskUserQuestion", brief: `${clip(question, 140)}${options.length ? `（选项: ${options.slice(0, 4).map((o: { label: string }) => o.label).join(" / ")}）` : ""}`, question, options, ...(p.multiSelect === true ? { multiSelect: true } : {}) } };
  }
  const toolName = typeof p?.toolName === "string" && p.toolName ? p.toolName : "unknown-tool";
  const input = p?.input && typeof p.input === "object" ? p.input : {};
  const command = toolName === "Bash" && typeof input.command === "string" ? input.command : undefined;
  return { kind: toolName === "Bash" ? "bash" : "tool", input, subject: { toolName, ...(command !== undefined ? { command } : {}), brief: `${toolName}: ${toolBrief(input)}` } };
}

export interface Judgement {
  /** 非 null = Kernel 直接答 allow，不进 pending */
  auto: { by: "policy" | "rule" | "all-access"; rule?: ApprovalRule } | null;
  policy: DecisionPolicy | null;
}
/**
 * 判定链（纯函数）：档位 → 策略 → 规则。
 *  - 提问永远问人；
 *  - all-access：工具调用一律放行（Runner 本该已经不发审批了，这是切档那一刻的残留）；
 *  - never：策略只给意见（policy.why 照写），规则也不生效，每条都问人；
 *  - ask：策略判 allow → 策略答；判 ask → 问人（硬门，「总是允许」规则顶不掉）；策略不管（没开）→ 规则命中就规则答，否则问人。
 * 认不出的工具（unknown-tool）只能问人。
 */
export function judge(args: { kind: DecisionKind; toolName: string; mode: ApprovalMode; verdict: PolicyVerdict | null; rule: ApprovalRule | null }): Judgement {
  // 拍板永远问人：没有策略、没有规则、全部放行档也不替它答（人工门不能被自动化掉）
  if (args.kind === "signoff") return { auto: null, policy: null };
  const policy: DecisionPolicy | null = args.verdict ? { verdict: args.verdict.decision, why: args.verdict.why } : null;
  if (args.kind === "question" || args.toolName === "unknown-tool") return { auto: null, policy: args.kind === "question" ? null : policy };
  if (args.mode === "all-access") return { auto: { by: "all-access" }, policy: null };
  if (args.mode === "never") return { auto: null, policy };
  if (args.verdict?.decision === "allow") return { auto: { by: "policy" }, policy };
  if (args.verdict?.decision === "ask") return { auto: null, policy };
  if (args.rule) return { auto: { by: "rule", rule: args.rule }, policy };
  return { auto: null, policy };
}

/** jsonl 每行是一条 Decision 的完整快照，同 id 后写覆盖前写（pending → decided 两行）。坏行跳过并计数（规则 9：丢弃可观测） */
export function foldDecisions(lines: Iterable<string>, into = new Map<string, Decision>()): { decisions: Map<string, Decision>; bad: number } {
  let bad = 0;
  for (const line of lines) {
    if (!line.trim()) continue;
    try {
      const d = JSON.parse(line) as Decision;
      if (!d || typeof d.id !== "string" || !d.id || !["pending", "decided", "expired"].includes(d.state)) { bad++; continue; }
      // 派生字段不信任持久化快照：旧版本曾把策略人工门写成 any，升级后挂着的卡也必须禁记住。
      d.rememberLimit = rememberLimitOf(d);
      if (typeof d.risky !== "boolean") d.risky = riskyOf(d);
      if (d.origin !== "runner" && d.origin !== "action") d.origin = d.kind === "signoff" ? "action" : "runner";
      const prev = into.get(d.id);
      // 已经收敛的不许被迟到的 pending 覆盖回去（并发写或重放时的保险）。
      // 唯一例外：拍板的 Action 被来源复活（openAction revive）——新一轮的 requestedAt 晚于上一轮收敛时刻，是新的一问
      if (prev && prev.state !== "pending" && d.state === "pending" && !(d.origin === "action" && d.requestedAt > (prev.outcome?.at ?? prev.requestedAt))) continue;
      into.set(d.id, d);
    } catch { bad++; }
  }
  return { decisions: into, bad };
}

export class DecisionError extends Error {
  constructor(readonly code: string, message: string, readonly status: number, readonly decision?: Decision) { super(message); this.name = "DecisionError"; }
}

export interface DecideInput { choice: DecisionChoice; answer?: string; remember?: RememberChoice | null; via?: DecisionVia }
/**
 * 人工作答的纯校验：已收敛 → 409；choice 与 kind 不配 → 400；高危命令 remember 超过本任务 → 400。
 * 策略本来就放行的调用（只会在 never 档出现），remember 一律忽略，note=remember-ignored——
 * 策略判问 / 拒绝是硬门，不能记住；只有没有策略判定时规则才可能自动放行。
 */
export function validateDecide(d: Decision, raw: { choice?: unknown; answer?: unknown; remember?: unknown }):
  { response: { allow: boolean; message?: string }; choice: DecisionChoice; answer?: string; remember: RememberChoice | null; note?: string; ruleKey: { kind: "bash" | "tool"; pattern: string } | null; ruleKeys?: { kind: "bash" | "tool"; pattern: string }[] } {
  if (d.state !== "pending") throw new DecisionError("DECISION_ALREADY_SETTLED", d.state === "expired" ? "这条审批已经过期收敛了" : "这条审批已经答过了", 409, d);
  const choice = raw.choice;
  if (choice !== "allow" && choice !== "deny" && choice !== "answer") throw new DecisionError("DECISION_CHOICE_INVALID", "choice 只能是 allow / deny / answer", 400);
  const answer = typeof raw.answer === "string" ? raw.answer : undefined;
  if (d.kind === "signoff") {
    // 拍板：answer = 选一个选项；deny = 搁置（Action 置 dismissed）。没有 allow、没有任何「记住」
    if (raw.remember != null) throw new DecisionError("DECISION_REMEMBER_INVALID", "拍板不能「记住」，每次都要你亲手选", 400);
    if (choice === "allow") throw new DecisionError("DECISION_CHOICE_INVALID", "拍板要选一个选项（answer），或搁置（deny）", 400);
    if (choice === "answer" && !(d.subject.options ?? []).some((o) => o.label === answer)) throw new DecisionError("DECISION_ANSWER_INVALID", "answer 必须是这张卡的选项之一", 400);
    return choice === "answer" ? { choice, answer, response: { allow: false, message: answer }, remember: null, ruleKey: null } : { choice, response: { allow: false }, remember: null, ruleKey: null };
  }
  if (d.kind === "question") {
    if (choice === "allow") throw new DecisionError("DECISION_CHOICE_INVALID", "提问只能 answer（回答）或 deny（跳过）", 400);
    if (choice === "answer" && !answer?.trim()) throw new DecisionError("DECISION_ANSWER_REQUIRED", "answer 不能为空", 400);
    if (raw.remember != null) throw new DecisionError("DECISION_REMEMBER_INVALID", "提问不能「记住」", 400);
    return choice === "answer" ? { choice, answer, response: { allow: false, message: answer }, remember: null, ruleKey: null } : { choice, response: { allow: false }, remember: null, ruleKey: null };
  }
  if (choice === "answer") throw new DecisionError("DECISION_CHOICE_INVALID", "工具审批只能 allow / deny", 400);
  if (raw.remember != null && normalizeRemember(raw.remember) === null) throw new DecisionError("DECISION_REMEMBER_INVALID", "remember 只能是 session / window / global", 400);
  const remember = choice === "allow" ? normalizeRemember(raw.remember) : null;
  if (choice === "deny") return { choice, response: { allow: false, ...(answer ? { message: answer } : {}) }, remember: null, ruleKey: null };
  if (!remember) return { choice, response: { allow: true }, remember: null, ruleKey: null };
  if (d.policy?.verdict === "allow") return { choice, response: { allow: true }, remember: null, note: "remember-ignored", ruleKey: null };
  if (d.policy) throw new DecisionError("DECISION_REMEMBER_TOO_BROAD", "策略要求每次确认，已记住的授权不适用；只能允许这一次", 400);
  const input = d.subject.toolName === "Bash" ? { command: d.subject.command ?? "" } : {};
  const key = patternFor(d.subject.toolName, input), keys = patternsFor(d.subject.toolName, input);
  if (!key || !keys) return { choice, response: { allow: true }, remember: null, note: "remember-ignored:no-pattern", ruleKey: null };
  // 复合命令按各段里最严的算：ls && rm -rf x 只能记到本任务
  const risky = keys.find((k) => isHighRiskPattern(k.kind, k.pattern));
  // approval.highRisk = always-ask：高危连本任务也不能记（键都算得出时 rememberLimit 只有这一种情况会是 none）
  if (risky && rememberLimitFor(d.subject.toolName, input) === "none") throw new DecisionError("DECISION_REMEMBER_TOO_BROAD", `「${risky.pattern}」是高危命令，当前策略是高危每次都问（approval.highRisk = always-ask），不能记住，只能允许这一次`, 400);
  if (remember !== "session" && risky) {
    throw new DecisionError("DECISION_REMEMBER_TOO_BROAD", `「${risky.pattern}」是高危命令，只能记住到本任务（session）；2 小时 / 总是会替以后所有会话放行它`, 400);
  }
  // 放行要求每一段都命中规则，所以「记住」要把每一段都记下（ruleKeys），只记代表键等于没记
  return { choice, response: { allow: true }, remember, ruleKey: key, ruleKeys: keys };
}

// ApprovalService：审批唯一入口的端到端用例。照 approval-sweep.test.ts 的写法起真 RunnerServer + 假 Provider：
// Provider 吐一条 approval-requested 后挂住，直到收到 approval-response 才结束这一轮——这样 Kernel 的答复走的是真协议。
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { SessionRepository } from "../../sessions/repository.ts";
import { RunnerEventJournal } from "../../runner/journals.ts";
import { RunnerServer, type RunnerProvider } from "../../runner/server.ts";
import { readRunJournalStrict, reduceRuns } from "../../runs/repository.ts";
import { KernelSessionService } from "../sessions/service.ts";
import type { PolicyLookups } from "../sessions/approval-sweep.ts";
import { ApprovalService, DecisionError, approvalService, onDecisionChanged, splitLegacyKey } from "./service.ts";
import { DecisionStore } from "./store.ts";
import { judge, validateDecide, withRememberLimit, type Decision } from "./decision.ts";
import { handleCardAction } from "../../lark-cards.ts";
import { cfg } from "../../util.ts";
import { matchRule, rememberRule } from "../../approval.ts";

const cleanups: (() => void)[] = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

const on = { enabled: true, protectedBranches: ["main", "release/*"] };
const off = { enabled: false, protectedBranches: ["main"] };
const lookups: PolicyLookups = { branch: async () => "ownward/x", prBase: async () => null };
const bash = (command: string) => ({ kind: "tool", toolName: "Bash", input: { command } });

/** 起一个会话 + Runner，让 Provider 发出一条审批并挂住。responses 收集 Kernel 回给 Provider 的 approval-response */
async function harness(payload: unknown, opts: { approvalMode?: "never" } = {}) {
  const root = mkdtempSync(join(tmpdir(), "ownward-approval-svc-")), cwd = join(root, "repo"); mkdirSync(cwd);
  const repo = new SessionRepository(root);
  const session = repo.reserve({ taskId: "task", providerId: "claude", cwd, access: "workspace" });
  if (opts.approvalMode) repo.updateGrants(session.id, { approvalMode: opts.approvalMode });
  let release!: () => void; const answered = new Promise<void>((resolve) => { release = resolve; });
  const responses: { response: string; message?: string; remember?: string | null }[] = [];
  const ev = (command: any, type: string, extra: Record<string, unknown> = {}) => ({ eventId: `${command.commandId}:${type}`, type, at: new Date().toISOString(), commandId: command.commandId, runId: command.runId, sessionId: command.sessionId, providerId: command.providerId, ...extra }) as any;
  const provider: RunnerProvider = { async *execute(command, input) {
    if (command.kind === "approval-response") { responses.push(JSON.parse(input)); yield ev(command, "started"); yield ev(command, "completed"); release(); return; }
    yield ev(command, "started");
    yield ev(command, "approval-requested", { approvalRequestId: "req-1", payload: JSON.stringify(payload) });
    await answered; yield ev(command, "completed");
  } };
  const server = new RunnerServer(root, () => provider); server.start();
  cleanups.push(() => { release(); server.stop(); rmSync(root, { recursive: true, force: true }); });
  const sessions = new KernelSessionService(root, { mode: "runner", roots: [root] });
  await sessions.send("task", { text: "go" });
  for (let i = 0; i < 300; i++) { if (new RunnerEventJournal(root).readStrict().some((e) => e.type === "approval-requested") && reduceRuns(readRunJournalStrict(root)).some((r) => r.status === "running")) break; await Bun.sleep(10); }
  const pendings: Decision[] = [];
  const make = (extra: ConstructorParameters<typeof ApprovalService>[1] = {}) => new ApprovalService(root, { policy: { conf: on, lookups }, onPending: (d) => pendings.push(d), ...extra });
  const waitAnswered = async () => { for (let i = 0; i < 300 && !responses.length; i++) await Bun.sleep(10); };
  const audit = () => existsSync(join(root, "approval-audit.jsonl")) ? readFileSync(join(root, "approval-audit.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
  return { root, session, sessions, responses, pendings, make, waitAnswered, audit };
}

describe("ApprovalService：策略先于可见", () => {
  test("① 策略判 allow 的请求永远不成为 pending：当场答掉、记 decided(by policy)、会话里看不到", async () => {
    const h = await harness(bash("git push -u origin HEAD"));
    const svc = h.make();
    // 判之前：刚到的请求不在会话 pending 里露脸（不再先闪「待批准」）
    expect((await h.sessions.state("task")).pending).toEqual([]);
    await svc.onRequested();
    await h.waitAnswered();
    expect(h.responses.map((r) => r.response)).toEqual(["allow"]);
    expect(h.pendings).toEqual([]);                                   // 没触发横幅 / 飞书卡
    expect(svc.list({ state: "pending" })).toEqual([]);
    expect(svc.get("task:req-1")).toMatchObject({ state: "decided", kind: "bash", policy: { verdict: "allow" }, outcome: { by: "policy", choice: "allow" } });
    expect((await h.sessions.state("task")).pending).toEqual([]);
    expect(h.audit()).toEqual([expect.objectContaining({ requestId: "req-1", decision: "auto-allow", by: "policy", decisionId: "task:req-1" })]);
    // 兜底 sweep 再跑也不会重复答
    await svc.sweep();
    expect(h.responses).toHaveLength(1);
  });

  test("② 判 ask 的成为 pending：list 查得到、会话 pending 带 decisionId/policy；decide 后 Runner 收到答复、变 decided；再 decide 409", async () => {
    const h = await harness(bash("git push origin main"));
    const svc = h.make();
    await svc.onRequested();
    expect(h.responses).toEqual([]);
    const [d] = svc.list({ state: "pending", taskId: "task" });
    expect(d).toMatchObject({ id: "task:req-1", state: "pending", kind: "bash", subject: { toolName: "Bash", command: "git push origin main" }, policy: { verdict: "ask", why: expect.stringContaining("main") } });
    expect(h.pendings.map((x) => x.id)).toEqual(["task:req-1"]);
    const pending = (await h.sessions.state("task")).pending as any[];
    expect(pending).toEqual([expect.objectContaining({ requestId: "req-1", decisionId: "task:req-1", policy: d.policy, rememberLimit: "none" })]);
    // onRequested 再来一次（同一条链的重入）：不重复发卡
    await svc.onRequested(); expect(h.pendings).toHaveLength(1);

    const decided = await svc.decide(d.id, { choice: "allow" }, "web");
    expect(h.responses).toEqual([expect.objectContaining({ response: "allow" })]);
    expect(decided).toMatchObject({ state: "decided", outcome: { by: "human", choice: "allow", via: "web" } });
    expect(svc.get(d.id)?.state).toBe("decided");
    expect((await h.sessions.state("task")).pending).toEqual([]);   // 答复在路上时也不再闪
    const again = await svc.decide(d.id, { choice: "deny" }, "web").catch((e) => e);
    expect(again).toBeInstanceOf(DecisionError);
    expect(again).toMatchObject({ code: "DECISION_ALREADY_SETTLED", status: 409, decision: { state: "decided" } });
    expect(h.responses).toHaveLength(1);
    // 重启：新实例从 decisions.jsonl 读回同样的结局
    expect(new ApprovalService(h.root).get(d.id)).toMatchObject({ state: "decided", outcome: { by: "human" } });
  });

  test("③ never 档：策略判 allow 的也进 pending，policy.why 照写；remember 被忽略并记 remember-ignored", async () => {
    const h = await harness(bash("git push -u origin HEAD"), { approvalMode: "never" });
    const svc = h.make();
    await svc.onRequested();
    expect(h.responses).toEqual([]);
    const [d] = svc.list({ state: "pending" });
    // 先取值再断言：bun 的 toMatchObject 遇到 asymmetric matcher 会把它写回被比对的对象
    const why = d.policy?.why;
    expect(d.policy?.verdict).toBe("allow");
    expect(typeof why === "string" && why.length > 0).toBe(true);
    expect(((await h.sessions.state("task")) as any).approvalMode).toBe("never");
    expect(((await h.sessions.state("task")).pending as any[])[0].rememberLimit).toBe("none");
    const decided = await svc.decide(d.id, { choice: "allow", remember: "global" });
    expect(decided.outcome).toMatchObject({ by: "human", choice: "allow", note: "remember-ignored" });
    expect(decided.outcome!.remember).toBeUndefined();
    expect(h.audit().at(-1)).toMatchObject({ decision: "allow", by: "user", note: "remember-ignored" });
    expect(h.audit().at(-1).ruleScope).toBeUndefined();
  });

  test("④ 飞书回调和旧 /api/dev/decision（decideLegacy）落到同一条 Decision", async () => {
    const h = await harness(bash("git push origin main"));
    const svc = h.make();
    await svc.onRequested();
    const prev = cfg.notify.larkUserId; cfg.notify.larkUserId = "ou_me";
    try {
      await handleCardAction({ operator_id: "ou_me", token: "", action_value: JSON.stringify({ t: "perm", taskId: "task", requestId: "req-1", allow: true }) }, { approvals: svc });
    } finally { cfg.notify.larkUserId = prev; }
    expect(h.responses).toEqual([expect.objectContaining({ response: "allow" })]);
    expect(svc.get("task:req-1")).toMatchObject({ state: "decided", outcome: { by: "human", via: "lark" } });
    // 移动端随后点同一张卡：同一条 Decision，如实 409，不重复答
    const late = await svc.decideLegacy("task", "req-1", { allow: false }, "mobile").catch((e) => e);
    expect(late).toMatchObject({ code: "DECISION_ALREADY_SETTLED", status: 409, decision: { id: "task:req-1", outcome: { via: "lark" } } });
    expect(h.responses).toHaveLength(1);
    expect(svc.list()).toHaveLength(1);
  });

  test("④' 旧接口先答：decideLegacy 换算成 decide，网页随后用 decisionId 再答 409", async () => {
    const h = await harness(bash("git push origin main"));
    const svc = h.make();
    await svc.onRequested();
    const d = await svc.decideLegacy("task", "req-1", { allow: false, message: "换个分支" }, "mobile");
    expect(d).toMatchObject({ id: "task:req-1", state: "decided", outcome: { by: "human", choice: "deny", via: "mobile" } });
    expect(h.responses).toEqual([expect.objectContaining({ response: "deny", message: "换个分支" })]);
    await expect(svc.decide("task:req-1", { choice: "allow" }, "web")).rejects.toMatchObject({ status: 409 });
  });

  test("⑤ 超时兜底：pending 超过 6 小时，sweep 拒绝并变 expired(by timeout)", async () => {
    const h = await harness(bash("git push origin main"));
    await h.make().onRequested();
    expect(h.responses).toEqual([]);
    const later = h.make({ now: () => Date.now() + 7 * 3600_000 });
    await later.sweep();
    await h.waitAnswered();
    expect(h.responses).toEqual([expect.objectContaining({ response: "deny", message: expect.stringContaining("6 小时") })]);
    expect(later.get("task:req-1")).toMatchObject({ state: "expired", outcome: { by: "timeout", choice: "deny" } });
    expect(h.audit().at(-1)).toMatchObject({ decision: "timeout", by: "system", decisionId: "task:req-1" });
    // 收敛过的不再被 onRequested 当新请求判
    await later.onRequested(); expect(h.responses).toHaveLength(1);
  });

  test("⑦ 高危命令 remember=global 被拒（400），仍是 pending；remember=session 可以", async () => {
    const h = await harness(bash("rm -rf build"));
    const svc = h.make({ policy: { conf: off, lookups } });   // 策略没开：问人
    await svc.onRequested();
    const [d] = svc.list({ state: "pending" });
    expect(((await h.sessions.state("task")).pending as any[])[0].rememberLimit).toBe("session");
    for (const remember of ["global", "window"] as const) {
      const e = await svc.decide(d.id, { choice: "allow", remember }).catch((x) => x);
      expect(e).toMatchObject({ code: "DECISION_REMEMBER_TOO_BROAD", status: 400 });
      expect(String(e.message)).toContain("rm -rf");
    }
    expect(svc.get(d.id)?.state).toBe("pending");
    expect(h.responses).toEqual([]);
    const ok = await svc.decide(d.id, { choice: "allow", remember: "session" });
    expect(ok.outcome).toMatchObject({ choice: "allow", remember: "session" });
    expect(h.audit().at(-1)).toMatchObject({ by: "user", ruleScope: "session", pattern: "rm -rf" });
  });

  test("提问永远问人：答 answer 走 deny+message 通道", async () => {
    const h = await harness({ kind: "question", question: "走哪边？", options: ["左", { label: "右", description: "绕远" }], multiSelect: true });
    const svc = h.make();
    await svc.onRequested();
    const [d] = svc.list({ state: "pending" });
    expect(d).toMatchObject({ kind: "question", policy: null, subject: { question: "走哪边？", options: [{ label: "左" }, { label: "右", description: "绕远" }], multiSelect: true } });
    // 会话 pending 带上归一化过的问句 / 选项 / 多选（新前端的提问卡只读这几项）
    const pending = (await h.sessions.state("task")).pending as any[];
    expect(pending).toEqual([expect.objectContaining({ decisionId: d.id, kind: "question", question: "走哪边？", options: [{ label: "左" }, { label: "右", description: "绕远" }], multiSelect: true, rememberLimit: "none" })]);
    await expect(svc.decide(d.id, { choice: "allow" })).rejects.toMatchObject({ code: "DECISION_CHOICE_INVALID", status: 400 });
    await svc.decide(d.id, { choice: "answer", answer: "左" });
    expect(h.responses).toEqual([expect.objectContaining({ response: "deny", message: "左" })]);
  });
});

describe("策略人工门与记住授权一致", () => {
  const python = `/repo/.venv/bin/python -I -c 'from dotenv import dotenv_values; from pymongo import MongoClient; e=dotenv_values("/repo/.env"); c=MongoClient(e["MONGO_URI"]); print(c.db.jobs.count_documents({}))'`;
  for (const [command, pattern] of [[python, "/repo/.venv/bin/python"], ["git push origin main", "git push"]] as const) {
    test(`${pattern}：已有泛授权仍问；拒绝所有记住档且不写规则、不答 Runner；允许一次成功`, async () => {
      const h = await harness(bash(command));
      const rulesFile = join(h.root, "approval-rules.json");
      rememberRule("global", undefined, "bash", pattern, rulesFile);
      expect(matchRule("task", "Bash", { command }, rulesFile)).not.toBeNull();
      const before = readFileSync(rulesFile, "utf8"), svc = h.make();
      await svc.onRequested();
      const d = svc.get("task:req-1")!;
      expect(d).toMatchObject({ state: "pending", policy: { verdict: "ask" }, rememberLimit: "none" });
      for (const remember of ["session", "window", "global"]) {
        await expect(svc.decide(d.id, { choice: "allow", remember }, "web")).rejects.toMatchObject({ code: "DECISION_REMEMBER_TOO_BROAD", status: 400 });
      }
      expect(h.responses).toEqual([]);
      expect(h.audit()).toEqual([]);
      expect(readFileSync(rulesFile, "utf8")).toBe(before);
      expect(svc.get(d.id)?.state).toBe("pending");
      await svc.decide(d.id, { choice: "allow" }, "web");
      expect(h.responses).toEqual([expect.objectContaining({ response: "allow" })]);
      expect(h.audit().at(-1)).toMatchObject({ by: "user", decision: "allow" });
      expect(h.audit().at(-1).ruleScope).toBeUndefined();
      expect(readFileSync(rulesFile, "utf8")).toBe(before);
    });
  }
  test("策略未启用：记住的规则仍可自动放行，不弹卡", async () => {
    const h = await harness(bash(python));
    rememberRule("global", undefined, "bash", "/repo/.venv/bin/python", join(h.root, "approval-rules.json"));
    const svc = h.make({ policy: { conf: off, lookups } });
    await svc.onRequested();
    expect(h.pendings).toEqual([]);
    expect(svc.get("task:req-1")).toMatchObject({ state: "decided", policy: null, outcome: { by: "rule" } });
  });
});

describe("判定链与人工校验（纯函数）", () => {
  const rule = { id: "r1", scope: "global" as const, kind: "bash" as const, pattern: "ls", createdAt: "2026-11-01T00:00:00Z" };
  test("档位 × 策略 × 规则", () => {
    const allow = { decision: "allow" as const, why: "工作区里" }, ask = { decision: "ask" as const, why: "合主干" };
    expect(judge({ kind: "bash", toolName: "Bash", mode: "ask", verdict: allow, rule: null }).auto?.by).toBe("policy");
    expect(judge({ kind: "bash", toolName: "Bash", mode: "ask", verdict: ask, rule }).auto).toBeNull();          // 规则顶不掉策略的问人
    expect(judge({ kind: "bash", toolName: "Bash", mode: "ask", verdict: null, rule }).auto?.by).toBe("rule");
    expect(judge({ kind: "bash", toolName: "Bash", mode: "never", verdict: allow, rule })).toEqual({ auto: null, policy: { verdict: "allow", why: "工作区里" } });
    expect(judge({ kind: "bash", toolName: "Bash", mode: "all-access", verdict: null, rule: null }).auto?.by).toBe("all-access");
    expect(judge({ kind: "question", toolName: "AskUserQuestion", mode: "all-access", verdict: null, rule: null }).auto).toBeNull();
    expect(judge({ kind: "tool", toolName: "unknown-tool", mode: "all-access", verdict: null, rule: null }).auto).toBeNull();
  });
  test("validateDecide：高危只许本任务；choice 与 kind 不配 400；收敛过 409", () => {
    const base: Decision = withRememberLimit({ id: "t:r", taskId: "t", sessionId: "t", requestId: "r", runId: "run", kind: "bash", subject: { toolName: "Bash", command: "git push --force origin x", brief: "" }, policy: null, state: "pending", requestedAt: "2026-11-01T00:00:00Z" });
    expect(() => validateDecide(base, { choice: "allow", remember: "global" })).toThrow(DecisionError);
    expect(validateDecide(base, { choice: "allow", remember: "session" })).toMatchObject({ remember: "session", ruleKey: { pattern: "git push --force" } });
    expect(validateDecide({ ...base, subject: { toolName: "Bash", command: "bun test", brief: "" } }, { choice: "allow", remember: "global" })).toMatchObject({ remember: "global" });
    expect(() => validateDecide(base, { choice: "answer", answer: "x" })).toThrow("allow / deny");
    expect(() => validateDecide({ ...base, state: "decided" }, { choice: "allow" })).toThrow(expect.objectContaining({ status: 409 }));
    // 纯赋值命令：归纳不出规则键 → 不记，旁注说明
    expect(validateDecide({ ...base, subject: { toolName: "Bash", command: "FOO=1", brief: "" } }, { choice: "allow", remember: "global" })).toMatchObject({ remember: null, note: "remember-ignored:no-pattern" });
    // 评审第 1 条：复合命令取最严的段；记住要带上每一段
    expect(() => validateDecide({ ...base, subject: { toolName: "Bash", command: "ls && rm -v -rf x", brief: "" } }, { choice: "allow", remember: "global" })).toThrow("rm -rf");
    expect(validateDecide({ ...base, subject: { toolName: "Bash", command: "ls && python3 -c 1", brief: "" } }, { choice: "allow", remember: "global" })).toMatchObject({ ruleKey: { pattern: "ls" }, ruleKeys: [{ pattern: "ls" }, { pattern: "python3" }] });
  });
});

describe("评审第 6 / 7 / 8 条：停机后的超时、gone、压实、未判请求的可见性", () => {
  test("首见就已超过 6 小时（停机很久再起来）：直接兜底拒绝收敛，不发卡", async () => {
    const h = await harness(bash("git push origin main"));
    const later = h.make({ now: () => Date.now() + 7 * 3600_000 });
    await later.onRequested();
    await h.waitAnswered();
    expect(h.pendings).toEqual([]);
    expect(h.responses).toEqual([expect.objectContaining({ response: "deny", message: expect.stringContaining("6 小时") })]);
    expect(later.get("task:req-1")).toMatchObject({ state: "expired", outcome: { by: "timeout", choice: "deny" } });
  });

  test("autoAnswer 返回 gone 也记一条 expired(note=gone)，之后 kick / sweep 不再重跑策略", async () => {
    const h = await harness(bash("git push -u origin HEAD"));
    let branchCalls = 0;
    const counting: PolicyLookups = { branch: async () => { branchCalls++; return "ownward/x"; }, prBase: async () => null };
    const gone = { respondApproval: async () => { throw Object.assign(new Error("not pending"), { code: "SESSION_APPROVAL_NOT_PENDING" }); }, setAccess: async () => ({}) } as any;
    const svc = h.make({ policy: { conf: on, lookups: counting }, sessions: () => gone });
    await svc.onRequested();
    expect(svc.get("task:req-1")).toMatchObject({ state: "expired", outcome: { note: "gone" } });
    expect(h.pendings).toEqual([]);
    const calls = branchCalls;
    await svc.onRequested(); await svc.sweep();
    expect(branchCalls).toBe(calls);
  });

  test("压实保留 journal 里仍在等的请求的 Decision（不管多旧），其余 7 天前收敛的删掉", () => {
    const root = mkdtempSync(join(tmpdir(), "ownward-decisions-compact-")); cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const store = new DecisionStore(root), old = "2026-10-01T00:00:00.000Z", now = Date.parse("2026-11-04T00:00:00Z");
    const d = (requestId: string): Decision => withRememberLimit({ id: `t:${requestId}`, taskId: "t", sessionId: "s", requestId, runId: "run", kind: "bash", subject: { toolName: "Bash", command: "ls", brief: "ls" }, policy: null, state: "decided", requestedAt: old, outcome: { by: "human", choice: "allow", at: old } });
    store.append(d("waiting")); store.append(d("done"));
    expect(store.compact(now, new Set(["s\0waiting"]), 0)).toBe(true);
    expect(store.list().map((x) => x.requestId)).toEqual(["waiting"]);
  });

  test("会话指纹带「已过宽限还没判」的计数：判定链坏了，过了宽限索引也会重写", async () => {
    const h = await harness(bash("git push origin main"));
    const before = h.sessions.indexSignature("task")!;
    expect(before).toContain("|g:0");
    (approvalService(h.root) as any).deps.unjudgedGraceMs = 0;   // 模拟已过 90s 宽限
    try {
      const overdue = h.sessions.indexSignature("task")!;
      expect(overdue).toContain("|g:1");
      expect(overdue).not.toBe(before);
      await approvalService(h.root).onRequested();   // 判过了：不再算「没判」
      expect(h.sessions.indexSignature("task")!).toContain("|g:0");
    } finally { (approvalService(h.root) as any).deps.unjudgedGraceMs = undefined; }
  });
});

describe("评审第 13 条：decisions.jsonl 读半行 / 写在半行后面", () => {
  const mk = (requestId: string, brief: string): Decision => withRememberLimit({ id: `t:${requestId}`, taskId: "t", sessionId: "s", requestId, runId: "run", kind: "bash", subject: { toolName: "Bash", command: brief, brief }, policy: null, state: "pending", requestedAt: "2026-11-04T00:00:00.000Z" });
  test("半行截在中文字符中间：剩余字节按 Buffer 留存，补全后读出来不是乱码", () => {
    const root = mkdtempSync(join(tmpdir(), "ownward-decisions-half-")); cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const { appendFileSync, mkdirSync: mk2 } = require("fs") as typeof import("fs");
    mk2(join(root, "kernel"), { recursive: true });
    const file = join(root, "kernel", "decisions.jsonl"), bytes = Buffer.from(JSON.stringify(mk("r1", "删除数据库")) + "\n");
    const cut = bytes.indexOf(Buffer.from("数")) + 1;   // 截在「数」的三个字节中间
    appendFileSync(file, bytes.subarray(0, cut));
    const store = new DecisionStore(root);
    expect(store.list()).toEqual([]);
    appendFileSync(file, bytes.subarray(cut));
    expect(store.get("t:r1")?.subject.brief).toBe("删除数据库");
    expect(store.bad).toBe(0);
  });
  test("上一个写者崩在半行：append 先补换行，新记录不被粘坏", () => {
    const root = mkdtempSync(join(tmpdir(), "ownward-decisions-torn-")); cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const { appendFileSync, mkdirSync: mk2 } = require("fs") as typeof import("fs");
    mk2(join(root, "kernel"), { recursive: true });
    appendFileSync(join(root, "kernel", "decisions.jsonl"), '{"id":"t:torn","taskId"');
    const store = new DecisionStore(root);
    store.append(mk("r2", "ls"));
    expect(new DecisionStore(root).get("t:r2")?.subject.brief).toBe("ls");
  });
});

test("评审第 14 条：旧 approval-sweep.json 的键里 requestId 带冒号也切得对", () => {
  expect(splitLegacyKey("sess-1:toolu:abc:1", new Set(["sess-1"]))).toEqual({ sessionId: "sess-1", requestId: "toolu:abc:1" });
  expect(splitLegacyKey("a:b:req", new Set(["a:b"]))).toEqual({ sessionId: "a:b", requestId: "req" });
  expect(splitLegacyKey("sess-2:req:x", new Set())).toEqual({ sessionId: "sess-2", requestId: "req:x" });
});

describe("评审第 17 条：decision SSE 只推要问人的", () => {
  test("策略当场放行的标 visible=false；要问人的 pending、人答掉的标 visible=true", async () => {
    const seen: { id: string; state: string; by?: string; visible: boolean }[] = [];
    onDecisionChanged((d, _root, meta) => seen.push({ id: d.id, state: d.state, by: d.outcome?.by, visible: meta.visible }));
    try {
      const auto = await harness(bash("git push -u origin HEAD"));
      await auto.make().onRequested(); await auto.waitAnswered();
      expect(seen).toEqual([{ id: "task:req-1", state: "decided", by: "policy", visible: false }]);
      seen.length = 0;
      const ask = await harness(bash("git push origin main"));
      const svc = ask.make();
      await svc.onRequested();
      await svc.decide("task:req-1", { choice: "deny" });
      expect(seen.map((x) => [x.state, x.visible])).toEqual([["pending", true], ["decided", true]]);
    } finally { onDecisionChanged(null); }
  });
});

describe("W7 ① 已通知手机（DESIGN.md §9.8）", () => {
  const MIN = 60_000;
  test("飞书卡发出成功才写 notified；发失败不写", async () => {
    const h = await harness(bash("git push origin main"));
    const sent: { id: string; reminder: boolean }[] = [];
    const ok = h.make({ phone: { async send(d, o) { sent.push({ id: d.id, reminder: o.reminder }); return { ok: true }; } } });
    await ok.onRequested();
    for (let i = 0; i < 50 && !ok.get("task:req-1")?.notified; i++) await Bun.sleep(5);
    expect(sent).toEqual([{ id: "task:req-1", reminder: false }]);
    expect(ok.get("task:req-1")).toMatchObject({ state: "pending", notified: { via: "lark", phone: expect.any(String) } });
    expect(ok.get("task:req-1")!.notified!.reminder).toBeUndefined();
    // 答掉之后 notified 留在收敛那一行（commit 不会被旧快照冲掉）
    await ok.decide("task:req-1", { choice: "deny" }, "web");
    expect(ok.get("task:req-1")).toMatchObject({ state: "decided", notified: { via: "lark" } });
  });
  test("发失败（飞书关着 / lark-cli 失败）不写 notified", async () => {
    const h = await harness(bash("git push origin main"));
    let calls = 0;
    const svc = h.make({ phone: { async send() { calls++; return { ok: false }; } } });
    await svc.onRequested();
    await Bun.sleep(20);
    expect(calls).toBe(1);
    expect(svc.get("task:req-1")!.notified).toBeUndefined();
  });

  function planted(now: { v: number }, phone: { ok: boolean; sent: { id: string; reminder: boolean }[] }) {
    const root = mkdtempSync(join(tmpdir(), "ownward-remind-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const svc = new ApprovalService(root, { now: () => now.v, onPending: () => {}, actions: { list: () => [], choose: async () => ({ status: 200, body: { ok: true, msg: "" } }), shelve: () => true },
      phone: { async send(d, o) { phone.sent.push({ id: d.id, reminder: o.reminder }); return { ok: phone.ok }; } } });
    const t0 = now.v;
    svc.store.append(withRememberLimit({ id: "t:r1", taskId: "t", sessionId: "s", requestId: "r1", runId: "run", kind: "bash", subject: { toolName: "Bash", command: "rm -rf x", brief: "Bash: rm -rf x" }, policy: null, state: "pending", requestedAt: new Date(t0).toISOString() }));
    return svc;
  }
  test("pending 超过 10 分钟还没通知到：sweep 补发一次带 reminder 的卡并写 notified；之后不再发", async () => {
    const now = { v: Date.parse("2026-11-04T08:00:00Z") }, phone = { ok: true, sent: [] as { id: string; reminder: boolean }[] };
    const svc = planted(now, phone);
    now.v += 9 * MIN; await svc.sweep();
    expect(phone.sent).toEqual([]);                                   // 不到 10 分钟不提醒
    now.v += 2 * MIN; await svc.sweep();
    expect(phone.sent).toEqual([{ id: "t:r1", reminder: true }]);
    expect(svc.get("t:r1")).toMatchObject({ state: "pending", notified: { via: "lark", reminder: true, phone: new Date(now.v).toISOString() } });
    now.v += 30 * MIN; await svc.sweep(); await svc.sweep();
    expect(phone.sent).toHaveLength(1);                               // 每条最多一次
  });
  test("补发也失败：本进程里不再每分钟重试（最多提醒一次），notified 仍为空", async () => {
    const now = { v: Date.parse("2026-11-04T08:00:00Z") }, phone = { ok: false, sent: [] as { id: string; reminder: boolean }[] };
    const svc = planted(now, phone);
    now.v += 11 * MIN; await svc.sweep(); now.v += MIN; await svc.sweep();
    expect(phone.sent).toHaveLength(1);
    expect(svc.get("t:r1")!.notified).toBeUndefined();
  });
  test("已收敛的不再提醒", async () => {
    const now = { v: Date.parse("2026-11-04T08:00:00Z") }, phone = { ok: true, sent: [] as { id: string; reminder: boolean }[] };
    const svc = planted(now, phone);
    const d = svc.get("t:r1")!;
    svc.store.append({ ...d, state: "decided", outcome: { by: "human", choice: "deny", at: new Date(now.v).toISOString() } });
    now.v += 20 * MIN; await svc.sweep();
    expect(phone.sent).toEqual([]);
  });
});

describe("ApprovalService：跨 run 复用相同 requestId 的防御隔离", () => {
  test("非 AGY Provider 在新一轮复用已收敛的 requestId 时，不被旧 Decision 吞掉且仍可正常审批", async () => {
    const root = mkdtempSync(join(tmpdir(), "ownward-approval-reuse-")), cwd = join(root, "repo"); mkdirSync(cwd);
    const repo = new SessionRepository(root);
    repo.reserve({ taskId: "task", providerId: "claude", cwd, access: "workspace" });
    let runCount = 0;
    let release!: () => void;
    const responses: { runId: string; requestId?: string; response: string }[] = [];
    const ev = (command: any, type: string, extra: Record<string, unknown> = {}) => ({
      eventId: `${command.commandId}:${type}`, type, at: new Date().toISOString(),
      commandId: command.commandId, runId: command.runId, sessionId: command.sessionId, providerId: command.providerId, ...extra,
    }) as any;
    const provider: RunnerProvider = {
      async *execute(command, input) {
        if (command.kind === "approval-response") {
          const parsed = JSON.parse(input);
          responses.push({ runId: command.runId, requestId: command.approvalRequestId, response: parsed.response });
          yield ev(command, "started");
          release();
          yield ev(command, "completed");
          return;
        }
        runCount++;
        const gate = new Promise<void>((r) => { release = r; });
        yield ev(command, "started", { nativeRef: "nat-reuse-1" });
        yield ev(command, "approval-requested", { approvalRequestId: "1", payload: JSON.stringify(bash(runCount === 1 ? "git push -u origin HEAD" : "git push origin main")) });
        await gate;
        yield ev(command, "completed");
      },
    };
    const server = new RunnerServer(root, () => provider); server.start();
    cleanups.push(() => { release?.(); server.stop(); rmSync(root, { recursive: true, force: true }); });
    const sessions = new KernelSessionService(root, { mode: "runner", roots: [root] });
    const svc = new ApprovalService(root, { policy: { conf: on, lookups }, onPending: () => {} });

    // Run 1：requestId="1" 被策略自动放行，写入 task:1 (decided)
    await sessions.send("task", { text: "turn 1" });
    for (let i = 0; i < 300; i++) {
      if (new RunnerEventJournal(root).readStrict().some((e) => e.type === "approval-requested")) break;
      await Bun.sleep(10);
    }
    await svc.onRequested();
    for (let i = 0; i < 300 && responses.length < 1; i++) await Bun.sleep(10);
    for (let i = 0; i < 300; i++) {
      await sessions.state("task");
      if (reduceRuns(readRunJournalStrict(root)).some((r) => r.status === "completed")) break;
      await Bun.sleep(10);
    }
    expect(svc.get("task:1")?.state).toBe("decided");

    // Run 2：同一会话新一轮再次发出裸 requestId="1"（需人工审批）
    await sessions.send("task", { text: "turn 2" });
    for (let i = 0; i < 300; i++) {
      await sessions.state("task");
      const reqs = new RunnerEventJournal(root).readStrict().filter((e) => e.type === "approval-requested");
      if (reqs.length >= 2 && reduceRuns(readRunJournalStrict(root)).some((r) => r.status === "running")) break;
      await Bun.sleep(10);
    }
    await svc.onRequested();
    const pending = svc.list({ state: "pending", taskId: "task" });
    expect(pending).toHaveLength(1);
    expect(pending[0].requestId).toBe("1");
    expect(pending[0].id).toBe(`task:${pending[0].runId}:1`);

    // 再次 onRequested 幂等，不重复建单
    await svc.onRequested();
    expect(svc.list({ state: "pending", taskId: "task" })).toHaveLength(1);

    // 人工批准：用原始 requestId="1" 正确回传给 Run 2，并收敛
    const decided = await svc.decide(pending[0].id, { choice: "allow" }, "web");
    expect(decided.state).toBe("decided");
    expect(responses).toHaveLength(2);
    expect(responses[1]).toMatchObject({ runId: pending[0].runId, requestId: "1", response: "allow" });
    expect(svc.list({ state: "pending", taskId: "task" })).toEqual([]);
  });
});

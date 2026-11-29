// 审批卡与档位的纯逻辑（decision-model.ts）：卡片状态机、rememberLimit → 下拉禁用项、档位文案、列表上的一句话。
import { describe, expect, test } from "bun:test";
import type { DecisionView } from "../types.ts";
import {
  BY_LABEL, decideBody, MODES, modeAvailability, modeLabel, nextPhase, outcomeText, pendingBody, pendingKind, pendingSentence, questionOf,
  rememberOptions, settledText, type CardPhase,
} from "./decision-model.ts";
import { mutationFor } from "./decision-model.ts";

const AT = "2026-11-04T10:00:00.000Z";
const dec = (o: Partial<DecisionView> = {}): DecisionView => ({
  id: "t:r", taskId: "t", sessionId: "t", requestId: "r", kind: "bash", subject: { toolName: "Bash", command: "git push origin master", brief: "Bash: git push origin master" },
  policy: { verdict: "ask", why: "推到受保护分支 master" }, state: "pending", requestedAt: AT, ...o,
});

describe("卡片状态机", () => {
  const idle: CardPhase = { k: "idle" };
  test("pending → submitting → settled（你）：以服务端回来的 outcome 为准", () => {
    const s = nextPhase(idle, { t: "submit", choice: "allow" });
    expect(s).toEqual({ k: "submitting", choice: "allow" });
    const done = nextPhase(s, { t: "ok", decision: dec({ state: "decided", outcome: { by: "human", choice: "allow", at: "2026-11-04T10:00:05.000Z", via: "web" } }), at: AT });
    expect(done).toEqual({ k: "settled", choice: "allow", by: "you", at: "2026-11-04T10:00:05.000Z" });
  });
  test("提交中再点不重复提交；settled 之后也不再变", () => {
    const s: CardPhase = { k: "submitting", choice: "allow" };
    expect(nextPhase(s, { t: "submit", choice: "deny" })).toBe(s);
    const done: CardPhase = { k: "settled", choice: "allow", by: "you", at: AT };
    expect(nextPhase(done, { t: "submit", choice: "deny" })).toBe(done);
    expect(nextPhase(done, { t: "fail", status: 500, msg: "x", at: AT })).toBe(done);
  });
  test("409 DECISION_ALREADY_SETTLED：不是错误，按那条 decision 显示「已在别处处理」", () => {
    const s: CardPhase = { k: "submitting", choice: "allow" };
    const r = nextPhase(s, { t: "fail", status: 409, errorCode: "DECISION_ALREADY_SETTLED", msg: "这条审批已经答过了", decision: dec({ state: "decided", outcome: { by: "human", choice: "deny", at: AT, via: "lark", answer: "别推" } }), at: "x" });
    expect(r).toEqual({ k: "settled", choice: "deny", by: "elsewhere", at: AT, via: "lark", answer: "别推" });
    expect(settledText(r as any, "3m 前")).toBe("已在别处处理（飞书） · 已拒绝 · 3m 前");
  });
  test("400 / 503 / 网络：error，带服务端的 msg；error 可以再提交", () => {
    const s: CardPhase = { k: "submitting", choice: "allow" };
    const e = nextPhase(s, { t: "fail", status: 400, errorCode: "DECISION_REMEMBER_TOO_BROAD", msg: "「rm -rf」是高危命令，只能记住到本任务", at: AT });
    expect(e).toEqual({ k: "error", msg: "「rm -rf」是高危命令，只能记住到本任务" });
    expect(nextPhase(s, { t: "fail", status: 409, errorCode: "DECISION_IN_FLIGHT", msg: "正在处理", at: AT })).toEqual({ k: "error", msg: "正在处理" });
    expect(nextPhase(e, { t: "submit", choice: "allow" })).toEqual({ k: "submitting", choice: "allow" });
  });
  test("灰态文案：你答的写「你 · 刚刚」", () => {
    expect(settledText({ k: "settled", choice: "allow", by: "you", at: AT }, "刚刚")).toBe("已允许 · 你 · 刚刚");
    expect(settledText({ k: "settled", choice: "answer", by: "you", at: AT }, "刚刚")).toBe("已回答 · 你 · 刚刚");
    expect(settledText({ k: "settled", choice: "deny", by: "elsewhere", at: AT }, "")).toBe("已在别处处理（飞书 / 手机） · 已拒绝");
  });
});

describe("rememberLimit → 「记住…」下拉", () => {
  const off = (l: any) => rememberOptions(l).filter((o) => o.disabled).map((o) => o.value);
  test("any：四项都能选；session：只到本任务（高危）；none / 缺省：只能「只这一次」", () => {
    expect(off("any")).toEqual([]);
    expect(off("session")).toEqual(["window", "global"]);
    expect(off("none")).toEqual(["session", "window", "global"]);
    expect(off(undefined)).toEqual(["session", "window", "global"]);
  });
  test("禁用的项说明原因", () => {
    expect(rememberOptions("session").find((o) => o.value === "global")?.why).toContain("高危命令只能记到本任务");
    expect(rememberOptions("none").find((o) => o.value === "session")?.why).toContain("记不住");
    expect(rememberOptions("any").every((o) => !o.why)).toBe(true);
  });
  test("body：allow 带 remember（只这一次 = null）；deny 的理由进 answer；不带空理由", () => {
    expect(decideBody("allow", { remember: "session" })).toEqual({ choice: "allow", remember: "session" });
    expect(decideBody("allow", { remember: "", answer: "忽略" })).toEqual({ choice: "allow", remember: null });
    expect(decideBody("deny", { answer: "  别推 " })).toEqual({ choice: "deny", answer: "别推" });
    expect(decideBody("deny", { answer: "  " })).toEqual({ choice: "deny" });
    expect(decideBody("answer", { answer: "左" })).toEqual({ choice: "answer", answer: "左" });
  });
});

describe("档位文案与可用性", () => {
  test("三档：策略自动 / 全部问我 / 全部放行，每档一句解释", () => {
    expect(MODES.map((m) => [m.mode, m.label])).toEqual([["ask", "策略自动"], ["never", "全部问我"], ["all-access", "全部放行"]]);
    expect(MODES.every((m) => m.explain.length > 10)).toBe(true);
    expect(MODES.find((m) => m.mode === "all-access")!.explain).toContain("正在等的审批也会一并放行");
    expect(modeLabel(undefined)).toBe("策略自动");
    expect(modeLabel("never")).toBe("全部问我");
  });
  test("只有 Runner 的 claude / codebuddy / agy 能切；全部放行要 allowFullAccess（已经放开的总能切回）", () => {
    expect(modeAvailability({ providerId: "codex", operability: "active" }, true).can).toBe(false);
    expect(modeAvailability({ providerId: "claude", operability: "readonly" }, true).can).toBe(false);
    expect(modeAvailability({ providerId: "claude", operability: "active" }, false)).toMatchObject({ can: true, allAccess: false });
    expect(modeAvailability({ providerId: "claude", operability: "active", fullAccess: true }, false)).toMatchObject({ can: true, allAccess: true });
    expect(modeAvailability({ providerId: "codebuddy", operability: "active" }, true)).toMatchObject({ can: true, allAccess: true });
    expect(modeAvailability({ providerId: "agy", operability: "active" }, true)).toMatchObject({ can: true, allAccess: true });
  });
});

describe("列表一句话与谁答的", () => {
  test("按第一条 pending 的 kind 写", () => {
    expect(pendingSentence(dec())).toBe("需要你批准 Bash: git push origin master");
    expect(pendingSentence(dec({ subject: { toolName: "Bash", command: "find data/releases -maxdepth 2 -type l -name node_modules -delete", brief: "" } }))).toBe("需要你批准 Bash: find data/releases -maxdepth 2 -type…");
    expect(pendingSentence(dec({ kind: "tool", subject: { toolName: "WebFetch", brief: "WebFetch: https://x.invalid" } }))).toBe("需要你批准 WebFetch: https://x.invalid");
    expect(pendingSentence(dec({ kind: "question", subject: { toolName: "AskUserQuestion", brief: "", question: "空号率的分母用哪个？" } }))).toBe("等你回答：空号率的分母用哪个？");
    expect(pendingSentence(null)).toBe("");
  });
  test("谁答的：策略 / 规则 / 你（非网页注明渠道）/ 超时", () => {
    expect(outcomeText(dec({ state: "decided", outcome: { by: "policy", choice: "allow", at: AT } }))).toEqual({ by: "策略", what: "允许" });
    expect(outcomeText(dec({ state: "decided", outcome: { by: "human", choice: "deny", answer: "别推", at: AT, via: "lark" } }))).toEqual({ by: "你（飞书）", what: "拒绝：别推" });
    expect(outcomeText(dec({ state: "expired", outcome: { by: "timeout", choice: "deny", at: AT } })).by).toBe("超时");
    expect(outcomeText(dec({ state: "decided", outcome: { by: "human", choice: "allow", remember: "session", at: AT, via: "web" } }))).toEqual({ by: "你", what: "允许（记住：本任务）" });
    expect(Object.keys(BY_LABEL)).toEqual(["policy", "rule", "human", "timeout", "all-access"]);
  });
  test("卡片内容：kind 兜底、Bash 取 command、提问读 Decision 投影的选项与多选，老形状兜底", () => {
    expect(pendingKind({ toolName: "AskUserQuestion" })).toBe("question");
    expect(pendingKind({ toolName: "Bash", kind: "tool" })).toBe("bash");
    expect(pendingKind({ toolName: "Edit", kind: "tool" })).toBe("tool");
    expect(pendingBody({ toolName: "Bash", input: { command: "ls -la" } })).toBe("ls -la");
    expect(pendingBody({ toolName: "Edit", input: { file_path: "a.ts" } })).toBe('{\n  "file_path": "a.ts"\n}');
    expect(questionOf({ question: "走哪边？", options: [{ label: "左", description: "近" }], multiSelect: true, input: { questions: [{ question: "旧", options: [] }] } }))
      .toEqual({ question: "走哪边？", options: [{ label: "左", description: "近" }], multiSelect: true });
    expect(questionOf({ brief: "x", input: { questions: [{ question: "旧问句", options: [{ label: "A" }] }] } })).toEqual({ question: "旧问句", options: [{ label: "A" }], multiSelect: false });
  });
});

test("评审 M2 mutationFor：失败的同一答复用 id，内容变了 / 没失败过用新的；error 带着 retry", () => {
  const retry = { cmid: "c1", sig: "s" };
  expect(mutationFor({ k: "idle" }, "s", "new")).toBe("new");
  expect(mutationFor({ k: "error", msg: "x", retry }, "s", "new")).toBe("c1");
  expect(mutationFor({ k: "idle", retry }, "s", "new")).toBe("c1");
  expect(mutationFor({ k: "error", msg: "x", retry }, "other", "new")).toBe("new");
  const sub = nextPhase({ k: "idle" }, { t: "submit", choice: "allow", retry });
  expect(nextPhase(sub, { t: "fail", status: 503, msg: "忙", at: "" })).toEqual({ k: "error", msg: "忙", retry });
});

/* ---------------- W6 请求坞 ---------------- */
import { dockFootnote, dockKeys, dockQueue, dockTitle, keyTarget, legacyRules, riskChip, ruleScopeKind, whyText } from "./decision-model.ts";
import type { PendingItem } from "../types.ts";

const pend = (o: Partial<PendingItem> = {}): PendingItem => ({ requestId: "r1", decisionId: "t1:r1", kind: "bash", toolName: "Bash", brief: "Bash: git push origin master", input: { command: "git push origin master" }, at: AT, policy: { verdict: "ask", why: "推到受保护分支 master" }, rememberLimit: "any", remember: { kind: "bash", pattern: "git push", risky: false }, ...o });

describe("请求坞：键目标与标题", () => {
  test("keyTarget：PendingItem 与 DecisionView 归一成同一个键目标；没判完（无 decisionId）为 null", () => {
    expect(keyTarget(pend())).toEqual({ id: "t1:r1", kind: "bash", limit: "any", toolName: "Bash", risky: false });
    expect(keyTarget(pend({ decisionId: null }))).toBeNull();
    expect(keyTarget(dec({ rememberLimit: "session" }))).toEqual({ id: "t:r", kind: "bash", limit: "session", toolName: "Bash", taskId: "t", risky: true });
    // 老 daemon 的 DecisionView 没有 rememberLimit：提问 / 策略放行按 none，其余按 any
    expect(keyTarget(dec({ kind: "question" }))!.limit).toBe("none");
    expect(keyTarget(dec({ policy: { verdict: "allow", why: "读文件" } }))!.limit).toBe("none");
    expect(keyTarget(dec())!.limit).toBe("any");
  });
  test("dockTitle：运行命令 / 写文件 / 联网 / 工具名 / 回答", () => {
    expect(dockTitle({ kind: "bash" })).toEqual(["需要你批准：运行命令"]);
    expect(dockTitle({ toolName: "Edit" })).toEqual(["需要你批准：写文件"]);
    expect(dockTitle({ toolName: "WebFetch" })).toEqual(["需要你批准：联网"]);
    expect(dockTitle({ toolName: "mcp__x" })).toEqual(["需要你批准：{0}", "mcp__x"]);
    expect(dockTitle({ toolName: "AskUserQuestion" })).toEqual(["需要你回答"]);
  });
  test("riskChip：高危（session 档 / risky）红、非高危绿、记不住的不贴、提问不贴", () => {
    expect(riskChip(pend({ rememberLimit: "session", remember: { kind: "bash", pattern: "rm -rf", risky: true } }))).toEqual({ level: "high", label: "高危" });
    expect(riskChip(pend())).toEqual({ level: "low", label: "低风险" });
    expect(riskChip(pend({ rememberLimit: "none", remember: undefined }))).toBeNull();
    expect(riskChip(pend({ kind: "question", toolName: "AskUserQuestion" }))).toBeNull();
  });
});

describe("请求坞：为什么问你 / 队列 / 三个键 / 脚注", () => {
  test("whyText：策略判定 + 记住哪类 + 高危限制，有啥写啥；没判定就说不在已记住的授权里", () => {
    expect(whyText(pend({ rememberLimit: "none", policy: { verdict: "ask", why: "碰到凭据" } }))).toBe("策略判「问」：碰到凭据；策略要求每次确认，已记住的授权不适用");
    expect(whyText(pend({ rememberLimit: "none", remember: { kind: "bash", pattern: "git push", risky: true } }))).toBe("策略判「问」：推到受保护分支 master；策略要求每次确认，已记住的授权不适用");
    expect(whyText(pend())).toBe("策略判「问」：推到受保护分支 master；「记住」会记「git push」这类命令");
    expect(whyText(pend({ policy: null, remember: undefined }))).toBe("策略没有判定，也不在已记住的授权里");
    expect(whyText(pend({ policy: { verdict: "allow", why: "跑测试" } }))).toContain("策略本可放行（跑测试）");
    expect(whyText(pend({ rememberLimit: "session", remember: { kind: "bash", pattern: "rm -rf", risky: true } }))).toContain("高危命令，只能记到本任务");
    expect(whyText(pend({ kind: "question", toolName: "AskUserQuestion", policy: null, rememberLimit: "none", remember: undefined }))).toBe("");
  });
  test("dockQueue：按 at 最早的那条当坞里的那条，其余只报个数；没 at 的排最后", () => {
    const a = pend({ requestId: "a", at: "2026-11-04T10:00:05.000Z" }), b = pend({ requestId: "b", at: AT }), c = pend({ requestId: "c", at: undefined });
    expect(dockQueue([a, c, b])).toEqual({ current: b, rest: 2 });
    expect(dockQueue([])).toEqual({ current: null, rest: 0 });
  });
  test("dockKeys：三个键 + 更多两档；any 全开、session 灰掉 2 小时 / 总是并写理由、none 连本任务也灰；手机没有「更多」", () => {
    const any = dockKeys("any");
    expect(any.main.map((k) => [k.act, k.disabled])).toEqual([["allow", false], ["session", false], ["deny", false]]);
    expect(any.main.map((k) => k.hint)).toEqual(["⏎", undefined, "esc"]);
    expect(any.more.map((k) => [k.act, k.disabled])).toEqual([["window", false], ["global", false]]);
    const s = dockKeys("session");
    expect(s.main[1]!.disabled).toBe(false);
    expect(s.more.map((k) => k.disabled)).toEqual([true, true]);
    expect(s.more[1]!.why).toContain("高危命令只能记到本任务");
    const n = dockKeys("none");
    expect(n.main[1]!.disabled).toBe(true);
    expect(n.main[1]!.why).toContain("记不住");
    expect(dockKeys(undefined).main[1]!.disabled).toBe(true);
    const m = dockKeys("any", { mobile: true });
    expect(m.more).toEqual([]);
    expect(m.main[1]!.label).toBe("本任务");
    // 「本任务 / 2 小时 / 总是」没有快捷键（§9.4）
    expect([...any.main, ...any.more].filter((k) => k.hint).map((k) => k.act)).toEqual(["allow", "deny"]);
  });
  test("dockFootnote：灰掉的档位为什么灰 + 队列计数；手机只说没有「总是允许」；提问没有记住那句", () => {
    expect(dockFootnote("any", 0)).toEqual(["「总是允许」只对非高危命令开放，且在设置 → 审批里可撤销"]);
    expect(dockFootnote("session", 1)).toEqual(["高危命令只能记到本任务，没有「2 小时」和「总是」", "一次只问一件，队列里还有 1 个请求"]);
    expect(dockFootnote("none", 0)[0]).toContain("记不住");
    expect(dockFootnote("any", 2, { mobile: true })).toEqual(["手机上没有「总是允许」", "一次只问一件，队列里还有 2 个请求"]);
    expect(dockFootnote("none", 0, { kind: "question" })).toEqual([]);
  });
});

describe("设置 → 审批：范围与旧规则", () => {
  test("ruleScopeKind：session / 带 expiresAt 的 global = 2 小时 / 其余总是", () => {
    expect(ruleScopeKind({ scope: "session" })).toBe("session");
    expect(ruleScopeKind({ scope: "global", expiresAt: AT })).toBe("window");
    expect(ruleScopeKind({ scope: "global" })).toBe("global");
  });
  test("legacyRules：没有 taskId 的才算旧规则", () => {
    expect(legacyRules([{ id: "a" }, { id: "b", taskId: "t" }, { id: "c", taskId: "" }]).map((r) => r.id)).toEqual(["a", "c"]);
  });
});

import { notifiedText, pendingFromDecision, precheckChip, precheckSentence } from "./decision-model.ts";
describe("W7 拍板 / 预审 / 已通知手机（纯逻辑）", () => {
  const so = { id: "t1:action:a", taskId: "t1", sessionId: "t1", requestId: "action:a", kind: "signoff", subject: { toolName: "拍板", brief: "选方案", question: "两个都行", options: [{ label: "A" }, { label: "B" }] }, policy: null, state: "pending", requestedAt: "2026-11-04T08:00:00Z", rememberLimit: "none" } as DecisionView;
  test("dockTitle / whyText / keyTarget / dockKeys 认 signoff", () => {
    const p = pendingFromDecision(so);
    expect(dockTitle(p)).toEqual(["需要你拍板：{0}", "选方案"]);
    expect(whyText(p)).toBe("两个都行");
    expect(riskChip(p)).toBeNull();
    expect(keyTarget(so)).toMatchObject({ kind: "signoff", limit: "none", options: ["A", "B"] });
    expect(keyTarget(p)).toMatchObject({ kind: "signoff", options: ["A", "B"] });
    const k = dockKeys("none", { signoff: ["A", "B"] });
    expect(k.main.map((x) => [x.act, x.label, x.choice, x.answer])).toEqual([["option", "A", "answer", "A"], ["option", "B", "answer", "B"], ["deny", "搁置", "deny", undefined]]);
    expect(k.more).toEqual([]);
    expect(dockFootnote("none", 2, { kind: "signoff" })).toEqual(["拍板没有「记住」：每次都要你亲手选", "一次只问一件，队列里还有 2 个请求"]);
  });
  test("precheckChip / precheckSentence / notifiedText", () => {
    expect(precheckChip(undefined)).toBeNull();
    expect(precheckChip({ by: "codex", risk: "low", summary: "x", at: "" })).toEqual({ level: "low", label: "预审 · 低风险" });
    expect(precheckChip({ by: "codex", risk: "medium", summary: "x", at: "" })?.label).toBe("预审 · 中");
    expect(precheckChip({ by: "codex", error: "e", at: "" })).toEqual({ level: "fail", label: "预审 · 失败" });
    expect(precheckSentence({ by: "codex", risk: "high", summary: "危险", at: "" })).toBe("Codex 预审：危险");
    expect(precheckSentence({ by: "codex", error: "e", at: "" })).toBe("");
    expect(notifiedText({ phone: "2026-11-04T08:07:00Z", via: "lark" }, () => "16:07")).toBe("已通知手机 · 16:07");
    expect(notifiedText(undefined, () => "x")).toBe("");
  });
});

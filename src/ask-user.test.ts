// ask_user：题目校验（超限 / 空的报错给模型）、用户提交的选择校验、纯文本兜底；工具只给 org-main、落台账、同题去重、
// 返回「这一轮到此结束」；投影进主对话（orgTurnReplies / 补卡 / 已答）与提交幂等（resolveAnswers）。
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { AskError, appendAsk, askAnswerText, askFallbackText, parseAsks, readAsks, validatePicks, validateQuestions, type AskQuestion } from "./ask-ledger.ts";
import { ASK_RETURN_NOTE, askUserTool, type AskUserDeps } from "./ask-user.ts";
import { agentToolNamesFor, loadAgentTools } from "./agent-tool-registry.ts";
import { NO_CONCLUSION, type CommandDeps } from "./command-report.ts";
import { appendLedger } from "./agent-mcp.ts";
import { orgTurnReplies, parseThread, recoverOrgPending, resolveAnswers, sweepAssistantReports, threadState, withAskAnswers, type AssistantMsg } from "./assistant.ts";
import { askWaiting, assistantGroupState } from "./work-items.ts";

const roots: string[] = [];
const tmp = () => { const r = mkdtempSync(join(tmpdir(), "ownward-ask-user-")); roots.push(r); return r; };
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

const opt = (label: string, extra: Record<string, unknown> = {}) => ({ label, description: `选 ${label} 的意思`, ...extra });
const Q1 = { question: "改动范围多大？", header: "范围", options: [opt("只改网页", { recommended: true }), opt("三端一起")] };
const Q2 = { id: "ship", question: "怎么上线？", multiSelect: true, options: [opt("预发布", { recommended: true }), opt("直接上生产"), opt("先不上")] };

describe("validateQuestions：模型给的题目", () => {
  test("合规的原样收下：id 缺省补 q1…、去首尾空白，只留认识的字段", () => {
    const qs = validateQuestions([{ ...Q1, question: "  改动范围多大？ ", junk: 1 }, Q2]);
    expect(qs).toEqual([
      { id: "q1", question: "改动范围多大？", header: "范围", options: [{ label: "只改网页", description: "选 只改网页 的意思", recommended: true }, { label: "三端一起", description: "选 三端一起 的意思" }] },
      { id: "ship", question: "怎么上线？", multiSelect: true, options: [{ label: "预发布", description: "选 预发布 的意思", recommended: true }, { label: "直接上生产", description: "选 直接上生产 的意思" }, { label: "先不上", description: "选 先不上 的意思" }] },
    ]);
  });
  const bad: [string, unknown, string][] = [
    ["空", [], "至少 1 道题"],
    ["不是数组", "x", "至少 1 道题"],
    ["超过 4 道", [Q1, Q1, Q1, Q1, Q1].map((q, i) => ({ ...q, id: `q${i}` })), "最多 4 道题"],
    ["问题是空的", [{ ...Q1, question: "  " }], "question 是空的"],
    ["选项少于 2", [{ ...Q1, options: [opt("a")] }], "至少要 2 个选项"],
    ["选项超过 4", [{ ...Q1, options: ["a", "b", "c", "d", "e"].map((l) => opt(l)) }], "最多 4 个选项"],
    ["label 空", [{ ...Q1, options: [opt(" "), opt("b")] }], "label 是空的"],
    ["没说明", [{ ...Q1, options: [{ label: "a" }, opt("b")] }], "description"],
    ["label 重复", [{ ...Q1, options: [opt("a"), opt("a")] }], "重复"],
    ["header 超 12 字", [{ ...Q1, header: "这是一个特别特别长的短标签啊" }], "header 太长"],
    ["单选两个推荐", [{ ...Q1, options: [opt("a", { recommended: true }), opt("b", { recommended: true })] }], "只能有一个推荐项"],
    ["id 重复", [{ ...Q1, id: "x" }, { ...Q2, id: "x" }], "重复"],
    ["id 不合法", [{ ...Q1, id: "有空 格" }], "id 只能是"],
    ["multiSelect 不是布尔", [{ ...Q1, multiSelect: "yes" }], "multiSelect"],
  ];
  for (const [name, raw, msg] of bad) test(`报错让模型改：${name}`, () => {
    expect(() => validateQuestions(raw)).toThrow(AskError);
    expect(() => validateQuestions(raw)).toThrow(msg);
  });
  test("多选题可以有多个推荐；header 按字数算（12 个汉字正好）", () => {
    expect(validateQuestions([{ ...Q2, options: [opt("a", { recommended: true }), opt("b", { recommended: true })] }])[0].options.filter((o) => o.recommended)).toHaveLength(2);
    expect(validateQuestions([{ ...Q1, header: "一二三四五六七八九十一二" }])[0].header).toBe("一二三四五六七八九十一二");
  });
});

describe("validatePicks：用户提交的选择", () => {
  const qs = validateQuestions([Q1, Q2]);
  test("只认卡上的题和选项；单选最多一个；没出现的题算没选；空选不记", () => {
    expect(validatePicks(qs, [{ id: "q1", labels: ["三端一起"] }, { id: "ship", labels: ["预发布", "先不上"] }])).toEqual({ ok: true, picks: [{ id: "q1", labels: ["三端一起"] }, { id: "ship", labels: ["预发布", "先不上"] }] });
    expect(validatePicks(qs, [{ id: "ship", labels: [] }])).toEqual({ ok: true, picks: [] });
    expect(validatePicks(qs, [{ id: "nope", labels: ["a"] }])).toMatchObject({ ok: false });
    expect(validatePicks(qs, [{ id: "q1", labels: ["编的"] }])).toMatchObject({ ok: false, msg: expect.stringContaining("没有的选项") });
    expect(validatePicks(qs, [{ id: "q1", labels: ["只改网页", "三端一起"] }])).toMatchObject({ ok: false, msg: expect.stringContaining("单选") });
    expect(validatePicks(qs, [{ id: "q1", labels: ["只改网页"] }, { id: "q1", labels: ["只改网页"] }])).toMatchObject({ ok: false });
    expect(validatePicks(qs, "x")).toMatchObject({ ok: false });
  });
});

test("纯文本兜底：编号、标签、可多选、推荐、说明都在（移动端 / 飞书照着打字回答）", () => {
  const text = askFallbackText(validateQuestions([Q1, Q2]));
  expect(text).toContain("1. **范围** 改动范围多大？");
  expect(text).toContain("2. 怎么上线？（可多选）");
  expect(text).toContain("   - 只改网页（推荐）：选 只改网页 的意思");
  expect(text).toContain("   - 直接上生产：选 直接上生产 的意思");
});

test("台账：只追加、坏行跳过", () => {
  const root = tmp();
  appendAsk({ ev: "asked", id: "ask-1", orgTaskId: "org-1", userMsgId: "u1", questions: validateQuestions([Q1]), modelInput: true, at: "2026-11-06T01:00:00Z" }, root);
  writeFileSync(join(root, "assistant", "asks.jsonl"), readFileSync(join(root, "assistant", "asks.jsonl"), "utf8") + "{坏行\n" + JSON.stringify({ ev: "other", id: "x" }) + "\n");
  expect(readAsks(root).map((r) => r.id)).toEqual(["ask-1"]);
  expect(parseAsks("")).toEqual([]);
});

describe("ask_user 工具", () => {
  const ORG = { id: "org-1", kind: "org-main", project: "vault", projectDir: "/vault", cwd: "/vault", task: "主会话", mode: "claude-bg", startedAt: "", status: "exited" } as any;
  const turn = (m: string) => ({ kind: "resume-run" as const, terminal: false, clientMutationId: m, createdAt: "2026-11-06T01:00:00Z" });
  const deps = (root: string, mutation = "assistant:u1"): AskUserDeps => ({ root, callerCommands: () => [turn(mutation)], now: () => Date.UTC(2026, 10, 6, 1, 1) });
  const caller = { mainTask: ORG, sessionLive: true, kind: "org-main" as const };

  test("只登记给 org-main", async () => {
    await loadAgentTools();
    expect(agentToolNamesFor("org-main")).toContain("ask_user");
    expect(agentToolNamesFor("role-main")).not.toContain("ask_user");
  });
  test("落台账（这一轮那句 user、modelInput），立刻返回「这一轮到此结束」；同一句话同样的题回原卡", async () => {
    const root = tmp();
    const r = await askUserTool(caller, { questions: [Q1, Q2] }, deps(root)) as any;
    expect(r).toMatchObject({ ask_id: expect.stringMatching(/^ask-[0-9a-f]{12}$/), questions: 2, note: ASK_RETURN_NOTE });
    expect(r.note).toContain("这一轮到此结束");
    expect(readAsks(root)).toEqual([{ ev: "asked", id: r.ask_id, orgTaskId: "org-1", userMsgId: "u1", questions: validateQuestions([Q1, Q2]), modelInput: true, at: "2026-11-06T01:01:00.000Z" }]);
    expect(await askUserTool(caller, { questions: [Q1, Q2] }, deps(root))).toMatchObject({ ask_id: r.ask_id, deduped: true });
    // 补充轮（迟到答复引出的）也归那句；不是用户的话引起的记空串
    await askUserTool(caller, { questions: [Q1] }, deps(root, "assistant:u1:late-cons-1"));
    await askUserTool(caller, { questions: [Q1] }, deps(root, "consult-late:x"));
    expect(readAsks(root).map((a) => a.userMsgId)).toEqual(["u1", "u1", ""]);
  });
  test("不合规的题不落台账，报错原样给模型；不是 org-main 不让调", async () => {
    const root = tmp();
    await expect(askUserTool(caller, { questions: [] }, deps(root))).rejects.toThrow("至少 1 道题");
    await expect(askUserTool({ ...caller, kind: "role-main", mainTask: { ...ORG, kind: "role-main" } }, { questions: [Q1] }, deps(root))).rejects.toThrow("只给 Ownward 主会话");
    expect(readAsks(root)).toEqual([]);
  });
});

describe("投影进主对话", () => {
  const NOW = Date.UTC(2026, 10, 6, 1, 10), at = (min: number) => new Date(NOW - min * 60_000).toISOString();
  const questions: AskQuestion[] = validateQuestions([Q1, Q2]);
  const ask = { id: "ask-1", userMsgId: "u1", questions };

  test("orgTurnReplies：这一轮问了题 → 正文后面一条卡（askUser + 纯文本兜底，modelInput）；只问没说话不算失败；别的句的卡不挂", () => {
    const out = orgTurnReplies("u1", { outcome: "done", report: "开工前先确认两件事" }, [], [], NOW, [ask, { ...ask, id: "ask-2", userMsgId: "u9" }]);
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({ replyTo: "u1", text: "开工前先确认两件事" });
    expect(out[0].askUser).toBeUndefined();
    expect(out[1]).toMatchObject({ replyTo: "u1", text: askFallbackText(questions), askUser: { id: "ask-1", questions, modelInput: true } });
    const silent = orgTurnReplies("u1", { outcome: "failed", report: NO_CONCLUSION }, [], [], NOW, [ask]);
    expect(silent).toHaveLength(1);
    expect(silent[0]).toMatchObject({ askUser: { id: "ask-1" } });
    expect(silent[0].error).toBeUndefined();
    // 真失败：原因照常有，卡也照出（题已经交出去了）
    const failed = orgTurnReplies("u1", { outcome: "failed", report: "没办成：撞到限流" }, [], [], NOW, [ask]);
    expect(failed.map((m) => [!!m.error, !!m.askUser])).toEqual([[true, false], [false, true]]);
  });

  test("withAskAnswers：卡上提交过就补上选了什么（只认第一次）；没答的不动", () => {
    const card: AssistantMsg = { id: "a1", role: "assistant", ts: at(5), replyTo: "u1", text: "…", askUser: { id: "ask-1", questions, modelInput: true } };
    const ans1: AssistantMsg = { id: "u2", role: "user", ts: at(3), text: "我的选择：…", answers: { askId: "ask-1", picks: [{ id: "q1", labels: ["三端一起"] }] } };
    const ans2: AssistantMsg = { ...ans1, id: "u3", ts: at(2), answers: { askId: "ask-1", picks: [] } };
    expect(withAskAnswers([card], [card])).toEqual([card]);
    const [out] = withAskAnswers([card], [card, ans1, ans2]);
    expect(out.askUser!.answer).toEqual({ msgId: "u2", ts: at(3), picks: [{ id: "q1", labels: ["三端一起"] }] });
    expect(card.askUser!.answer).toBeUndefined();
  });

  test("resolveAnswers：提交幂等——卡不存在报错、答过的回原来那句、选项对不上报错", () => {
    const card: AssistantMsg = { id: "a1", role: "assistant", ts: at(5), replyTo: "u1", text: "…", askUser: { id: "ask-1", questions, modelInput: true } };
    expect(resolveAnswers([card], { askId: "nope", picks: [] })).toEqual({ ok: false, msg: "这张卡不存在" });
    expect(resolveAnswers([card], null)).toEqual({ ok: false, msg: "这张卡不存在" });
    expect(resolveAnswers([card], { askId: "ask-1", picks: [{ id: "q1", labels: ["编的"] }] })).toMatchObject({ ok: false });
    expect(resolveAnswers([card], { askId: "ask-1", picks: [{ id: "q1", labels: ["三端一起"] }] })).toEqual({ ok: true, answers: { askId: "ask-1", picks: [{ id: "q1", labels: ["三端一起"] }] }, text: askAnswerText(questions, [{ id: "q1", labels: ["三端一起"] }]) });
    // 正文按 picks 生成：没选的题写「没选，按默认」（评审 L2：客户端带来的正文不用）
    expect(askAnswerText(questions, [{ id: "q1", labels: ["三端一起"] }])).toBe(`我的选择：\n1. ${questions[0].question} → 三端一起\n2. ${questions[1].question} → 没选，按默认`);
    const prev: AssistantMsg = { id: "u2", role: "user", ts: at(3), text: "x", answers: { askId: "ask-1", picks: [] } };
    expect(resolveAnswers([card, prev], { askId: "ask-1", picks: [{ id: "q1", labels: ["只改网页"] }] })).toEqual({ ok: true, dup: prev });
  });

  test("看板：卡没答、之后也没再说话 = 等你回答；卡上提交过、或直接打字回了 = 不再等", () => {
    const card = { id: "a1", role: "assistant", ts: at(5), replyTo: "u1", text: "…", askUser: { id: "ask-1" } };
    const user = { id: "u1", role: "user", ts: at(6), text: "改一下" };
    const st = (extra: any[] = []) => ({ messages: [user, card, ...extra], busy: [], orphans: [] });
    const g = { key: "u1", items: [card] as any[] };
    expect(askWaiting(card, st().messages)).toBe(true);
    expect(assistantGroupState(g, st(), [])).toEqual({ key: "ask", label: "等你回答" });
    expect(askWaiting(card, st([{ id: "u2", role: "user", ts: at(1), text: "就只改网页吧" }]).messages)).toBe(false);
    expect(askWaiting({ ...card, askUser: { id: "ask-1", answer: {} } }, st().messages)).toBe(false);
    expect(assistantGroupState({ key: "u1", items: [{ ...card, askUser: { id: "ask-1", answer: {} } }] }, st(), [])).toEqual({ key: "done", label: "已回复" });
  });

  test("补卡：不是那句主回合里问的（补充轮 / 不是用户的话引起的）由巡检补出来，只补一次；主回合还没收尾的先等", async () => {
    const root = tmp();
    mkdirSync(join(root, "assistant"), { recursive: true });
    const msgs: AssistantMsg[] = [
      { id: "u1", role: "user", text: "a", ts: at(9) }, { id: "a1", role: "assistant", text: "好", ts: at(8), replyTo: "u1" },
      { id: "u2", role: "user", text: "b", ts: at(5) },
    ];
    writeFileSync(join(root, "assistant", "thread.jsonl"), msgs.map((m) => JSON.stringify(m)).join("\n") + "\n");
    const rec = (id: string, userMsgId: string) => appendAsk({ ev: "asked", id, orgTaskId: "org-1", userMsgId, questions, modelInput: true, at: at(4) }, root);
    rec("ask-u1", "u1"); rec("ask-none", ""); rec("ask-u2", "u2"); rec("ask-other-org", "u1");
    writeFileSync(join(root, "assistant", "asks.jsonl"), readFileSync(join(root, "assistant", "asks.jsonl"), "utf8").replace(/"ask-other-org","orgTaskId":"org-1"/, `"ask-other-org","orgTaskId":"org-old"`));
    const org = { id: "org-1", kind: "org-main", cwd: "/vault" } as any;
    const deps: CommandDeps = { tasks: () => [org], session: () => ({ id: "s" }), command: () => null, terminal: () => null, queued: () => false, state: async () => ({ messages: [] }) };
    expect(await sweepAssistantReports(deps, root, NOW)).toBe(2);
    const read = () => parseThread(readFileSync(join(root, "assistant", "thread.jsonl"), "utf8"));
    expect(read().filter((m) => m.askUser).map((m) => [m.askUser!.id, m.replyTo ?? null])).toEqual([["ask-u1", "u1"], ["ask-none", null]]);
    expect(await sweepAssistantReports(deps, root, NOW)).toBe(0);
    // 卡算那句的回话：不是 orphan
    expect(threadState(read(), new Set()).orphans).toEqual(["u2"]);
  });
  test("那句话已经成了 orphan（找回过、不在途、超过 2 分钟没回话）：卡不再死等，挂在它下面；派发卡同理（评审 L4）", async () => {
    const root = tmp();
    mkdirSync(join(root, "assistant"), { recursive: true });
    const msgs: AssistantMsg[] = [{ id: "u2", role: "user", text: "b", ts: at(5) }, { id: "u3", role: "user", text: "c", ts: at(1) }];
    writeFileSync(join(root, "assistant", "thread.jsonl"), msgs.map((m) => JSON.stringify(m)).join("\n") + "\n");
    appendAsk({ ev: "asked", id: "ask-u2", orgTaskId: "org-1", userMsgId: "u2", questions, modelInput: true, at: at(4) }, root);
    appendAsk({ ev: "asked", id: "ask-u3", orgTaskId: "org-1", userMsgId: "u3", questions, modelInput: true, at: at(1) }, root);
    appendLedger({ ev: "requested", id: "q2", roleId: "owner-internal", mainTaskId: "org-1", kind: "start", text: "x", at: at(4), userMsgId: "u2", taskId: "t2", mutationId: "dispatch:t2" }, root);
    const org = { id: "org-1", kind: "org-main", cwd: "/vault" } as any, t2 = { id: "t2", roleId: "owner-internal", roleName: "ownward Owner", title: "改排序", task: "改排序" } as any;
    const deps: CommandDeps = { tasks: () => [org, t2], session: () => ({ id: "s" }), command: () => null, terminal: () => null, queued: () => false, state: async () => ({ messages: [] }) };
    const read = () => parseThread(readFileSync(join(root, "assistant", "thread.jsonl"), "utf8"));
    // 启动后还没找回过：照旧等
    expect(await sweepAssistantReports(deps, root, NOW)).toBe(0);
    await recoverOrgPending(deps, root, NOW);
    expect(await sweepAssistantReports(deps, root, NOW)).toBe(2);
    expect(read().filter((m) => m.askUser || m.dispatch).map((m) => [m.askUser?.id ?? m.dispatch?.requestId, m.replyTo])).toEqual([["q2", "u2"], ["ask-u2", "u2"]]);
    // u3 刚发出 1 分钟：还可能有那一轮的回话，先等
    expect(read().some((m) => m.askUser?.id === "ask-u3")).toBe(false);
    expect(threadState(read(), new Set()).orphans).toEqual(["u3"]);
  });
});

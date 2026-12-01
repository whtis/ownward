import { describe, expect, test } from "bun:test";
import { checkRows, checksApply, checksSummary, duplicateReplyIndex, editedFiles, fill, headlineOf, leadOf, nowDoing, outcomeOf, prMetric, steps, testMetric } from "./card-model.ts";
import type { PipelineDetail } from "../types.ts";

const pl = (o: Partial<PipelineDetail>): PipelineDetail => ({ status: "done", route: "code", note: "", prUrl: "", base: "main", integrated: false, released: false, releasedAt: "", release: {}, nodes: [], runs: [], addenda: [], ...o });
const run = (stage: string, artifacts: Record<string, unknown>, model = "opus") => ({ stage, label: stage, n: 1, model, provider: "claude", startedAt: "2026-11-04T08:00:00Z", endedAt: "2026-11-04T08:10:00Z", outcome: "done", note: "", followUp: "", summary: "", artifacts });

describe("headlineOf", () => {
  test("有 headline 用 headline，原话作副标题；相同就不重复", () => {
    expect(headlineOf({ headline: "给 sum.ts 加 multiply", title: "给 sum.ts 加一个 multiply(a, b) 函数，返回两数之积" })).toEqual({ title: "给 sum.ts 加 multiply", sub: "给 sum.ts 加一个 multiply(a, b) 函数，返回两数之积" });
    expect(headlineOf({ headline: "一样", title: "一样" })).toEqual({ title: "一样", sub: "" });
  });
  test("没有 headline：原话前 24 字兜底，超长才有副标题", () => {
    expect(headlineOf({ title: "短标题" })).toEqual({ title: "短标题", sub: "" });
    const long = "一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十";
    expect(headlineOf({ title: long })).toEqual({ title: `${long.slice(0, 24)}…`, sub: long });
  });
});

describe("steps / outcomeOf", () => {
  test("节点 → 字形；跳过的不画；ship 叫 PR", () => {
    expect(steps([{ stage: "plan", label: "方案", state: "done" }, { stage: "test", label: "自测", state: "running" }, { stage: "review", label: "评审", state: "skipped" }, { stage: "ship", label: "交付", state: "pending" }, { stage: "release", label: "上线", state: "waiting" }]))
      .toEqual([{ glyph: "done", label: "方案" }, { glyph: "run", label: "自测" }, { glyph: "todo", label: "PR" }, { glyph: "wait", label: "上线" }]);
  });
  test("流水线 done → 可发布 / 已上线；answered → 已答；waiting 带 note；没流水线看退出码和出错数", () => {
    expect(outcomeOf({ pipeline: pl({}), hasConclusion: true, latestErrors: 0 })).toEqual({ glyph: "ok", text: "可发布" });
    expect(outcomeOf({ pipeline: pl({ released: true }), hasConclusion: true, latestErrors: 0 }).text).toBe("已上线");
    expect(outcomeOf({ pipeline: pl({ status: "answered" }), hasConclusion: true, latestErrors: 0 }).text).toBe("已答");
    expect(outcomeOf({ pipeline: pl({ status: "waiting", note: "方案是空的" }), hasConclusion: false, latestErrors: 0 })).toEqual({ glyph: "wait", text: "停下了：方案是空的" });
    expect(outcomeOf({ pipeline: null, status: "exited", exitCode: 1, hasConclusion: false, latestErrors: 0 })).toEqual({ glyph: "bad", text: "失败：退出码 1" });
    expect(outcomeOf({ pipeline: null, hasConclusion: false, latestErrors: 2 }).glyph).toBe("bad");
    expect(outcomeOf({ pipeline: null, hasConclusion: true, latestErrors: 2 })).toEqual({ glyph: "ok", text: "已答" });
  });
});

describe("检查页适不适用（W8 A5 / 评审 M8：先看任务自身事实，拿不准就照原样列缺项）", () => {
  const repo = (o: object = {}) => ({ dirty: 0, diffStat: "", pr: null, isWorktree: true, ...o });
  const base = { pipeline: null, verifications: [] as any[], edited: false as boolean | null, diffstat: undefined as any, repo: repo() as any };
  test("只读问答（预发布 20261103-c8ny：自己的 worktree 干净、diffstat 0、会话里没改过文件、没验证记录、没 PR）→ 不是编码任务", () => {
    expect(checksApply({ ...base, diffstat: { files: 0, add: 0, del: 0 } })).toBe(false);
    expect(checksApply({ ...base, pipeline: { status: "answered", route: "answer", runs: [] } as any, repo: null })).toBe(false);   // 流水线判过只答：不用看仓库
  });
  test("主检出本来就脏：不能把只读问答判成编码任务，也不能拿它判「不是」——拿不准，照原样列缺项", () => {
    expect(checksApply({ ...base, repo: repo({ isWorktree: false, dirty: 7, diffStat: " 7 files changed" }) })).toBe(true);
    expect(checksApply({ ...base, repo: repo({ isWorktree: false }) })).toBe(true);
  });
  test("会话里改过文件 / 改代码的流水线 / 有验证记录 / 有 PR / worktree 里有改动：照旧列判据；会话截了头、仓库没读到也照旧列", () => {
    expect(checksApply({ ...base, edited: true })).toBe(true);
    expect(checksApply({ ...base, edited: null })).toBe(true);
    expect(checksApply({ ...base, pipeline: { status: "answered", route: "answer", runs: [] } as any, edited: true })).toBe(true);
    expect(checksApply({ ...base, pipeline: { status: "running", route: "code", runs: [] } as any })).toBe(true);
    expect(checksApply({ ...base, verifications: [{ label: "bun test", scope: "test", ok: true }] })).toBe(true);
    expect(checksApply({ ...base, prUrl: "https://github.com/o/r/pull/1" })).toBe(true);
    expect(checksApply({ ...base, repo: repo({ dirty: 2 }) })).toBe(true);
    expect(checksApply({ ...base, diffstat: { files: 1, add: 3, del: 0 } })).toBe(true);
    expect(checksApply({ ...base, repo: null })).toBe(true);
  });
  test("editedFiles：Edit / Write / apply_patch 算改过；没有且会话完整 → false；截了头 → null", () => {
    expect(editedFiles({ msgs: [{ role: "tool", name: "Bash" }, { role: "tool", name: "Edit" }], truncated: false })).toBe(true);
    expect(editedFiles({ msgs: [{ role: "tool", name: "apply_patch" }], truncated: true })).toBe(true);
    expect(editedFiles({ msgs: [{ role: "tool", name: "Read" }], truncated: false })).toBe(false);
    expect(editedFiles({ msgs: [], truncated: true })).toBeNull();
  });
});

describe("指标与检查页", () => {
  test("测试：自测 verdict 优先，再看 verify 字段，没有就不画", () => {
    expect(testMetric(pl({ runs: [run("test", { verdict: { passed: true, failed: [] } })] }), [])).toMatchObject({ value: "通过", tone: "ok" });
    expect(testMetric(pl({ runs: [run("test", { verdict: { passed: false, failed: ["a.test.ts"] } })] }), [])).toMatchObject({ value: "没过：a.test.ts", tone: "bad" });
    expect(testMetric(null, [{ label: "bun test", scope: "bun test", ok: true }])).toMatchObject({ value: "bun test 通过", tone: "ok" });
    expect(testMetric(null, [])).toBeNull();
  });
  test("PR：没有 → 未开；有 → #n 状态", () => {
    expect(prMetric(null)).toMatchObject({ value: "未开" });
    expect(prMetric({ number: 7, state: "OPEN", url: "https://github.com/a/b/pull/7" })).toMatchObject({ value: "#7 待合并", url: "https://github.com/a/b/pull/7" });
    expect(prMetric({ number: 7, state: "MERGED" })).toMatchObject({ value: "#7 已合并", tone: "ok" });
  });
  test("有流水线：五行全读流水线各段；还没轮到的是「还没到」（计入分母）；会话里的验证记录不算", () => {
    const rows = checkRows({ pipeline: pl({ status: "running", runs: [run("test", { verdict: { passed: true, failed: [] } }), run("review", { verdict: "pass" })] }), verifications: [{ label: "verify", scope: "./verify.sh", ok: true }], pr: null });
    expect(rows.map((r) => `${r.key}:${r.state}`)).toEqual(["verify:none", "test:ok", "review:ok", "stage:none", "pr:none"]);
    expect(rows[0]!.text).toBe("还没到");
    expect(rows[2]!.text).toBe("通过 · opus");
    expect(checksSummary(rows, pl({ status: "running" }))).toEqual({ ok: 2, total: 5, releasable: false, missing: ["verify", "预发布", "PR CI"], fromSession: false, noCode: false });
    expect(checksSummary(rows, pl({})).releasable).toBe(true);
  });
  test("Kernel 段的读数：verify / 预发布看退出码，PR CI 看检查；没登记命令、没配 CI 是不适用，不计数", () => {
    const url = "https://github.com/o/r/pull/7";
    const all = checkRows({ pipeline: pl({ runs: [
      run("test", { verdict: { passed: true, failed: [] } }), run("review", { verdict: "pass" }),
      run("verify", { passed: true, command: "bash verify.sh", exitCode: 0 }), run("ship", { prUrl: url }), run("ci", { state: "pass", url }), run("stage", { passed: true, command: "make stage", exitCode: 0 }),
    ] }), verifications: [], pr: null }, fill);
    expect(all.map((r) => `${r.key}:${r.state}:${r.text}`)).toEqual(["verify:ok:bash verify.sh 通过", "test:ok:通过", "review:ok:通过 · opus", "stage:ok:make stage 通过", "pr:ok:CI 全过"]);
    expect(all[4]!.url).toBe(url);
    // Go 项目：没有 verify / 预发布命令 → 3/3；PR 也没有检查 → 2/2
    const go = checkRows({ pipeline: pl({ runs: [
      run("test", { verdict: { passed: true, failed: [] } }), run("review", { verdict: "pass" }),
      run("verify", { skipped: true, reason: "项目没有登记 verify 命令" }), run("ship", { prUrl: url }), run("ci", { state: "pass", url }), run("stage", { skipped: true, reason: "项目没有登记预发布命令" }),
    ] }), verifications: [], pr: null });
    expect(go.map((r) => `${r.key}:${r.state}`)).toEqual(["verify:na", "test:ok", "review:ok", "stage:na", "pr:ok"]);
    expect(go[0]!.text).toBe("项目没有登记 verify 命令");
    expect(checksSummary(go, pl({ status: "running" }))).toMatchObject({ ok: 3, total: 3, missing: [], releasable: true });
    const noCi = checkRows({ pipeline: pl({ runs: [run("ci", { state: "none", url })] }), verifications: [], pr: null });
    expect(noCi[4]).toMatchObject({ state: "na", text: "这个 PR 没有检查（仓库没配 CI）", url });
    // 没过：退出码、没过的检查点名
    const bad = checkRows({ pipeline: pl({ status: "waiting", runs: [run("verify", { passed: false, command: "bash verify.sh", exitCode: 1 }), run("ci", { state: "fail", failed: ["build", "lint"], url })] }), verifications: [], pr: null });
    expect(bad.find((r) => r.key === "verify")).toMatchObject({ state: "bad", text: "bash verify.sh 没过（退出码 1）" });
    expect(bad.find((r) => r.key === "pr")).toMatchObject({ state: "bad", text: "CI 没过：build、lint", url });
  });
  test("评审被设置跳过：不适用（设置里跳过了）；正在跑的段写「正在跑」；追加之后读这一轮的", () => {
    const skipped = pl({ status: "running", nodes: [{ stage: "review", label: "评审", state: "skipped", n: 0 }], runs: [run("test", { verdict: { passed: true, failed: [] } }), { ...run("verify", {}), endedAt: "" }] });
    const rows = checkRows({ pipeline: skipped, verifications: [], pr: null });
    expect(rows.find((r) => r.key === "review")).toMatchObject({ state: "na", text: "设置里跳过了" });
    expect(rows.find((r) => r.key === "verify")).toMatchObject({ state: "none", text: "正在跑" });
    expect(checksSummary(rows, skipped)).toMatchObject({ total: 4, missing: ["verify", "预发布", "PR CI"] });
    const again = pl({ status: "running", runs: [run("verify", { passed: true, command: "v", exitCode: 0 }), { ...run("fix", {}), followUp: "再改一下" }] });
    expect(checkRows({ pipeline: again, verifications: [], pr: null })[0]).toMatchObject({ state: "none", text: "还没到" });
  });
  test("没走流水线（或流水线判过只答 / 只办）：照旧从会话记录里找，标明来源", () => {
    const all = checkRows({ pipeline: null, verifications: [{ label: "verify", scope: "verify", ok: true }, { label: "bun test", scope: "t", ok: true }, { label: "预发布", scope: "stage", ok: true }], pr: { number: 1, state: "MERGED" } });
    expect(all.find((r) => r.key === "pr")).toMatchObject({ state: "ok", text: "#1 已合并（CI 结果没有读数）" });
    expect(checksSummary(all, null)).toMatchObject({ missing: ["评审"], fromSession: true });
    expect(checksSummary(all, null).noCode).toBe(false);
    const doRoute = pl({ route: "do", runs: [] });
    expect(checksSummary(checkRows({ pipeline: doRoute, verifications: [], pr: null }), doRoute)).toMatchObject({ fromSession: true, noCode: true });
  });
  test("老流水线（这一轮没有 verify 就已经交付）：verify / 预发布 / PR CI 写「老流水线没有这一道」，不计数", () => {
    const old = pl({ prUrl: "https://github.com/o/r/pull/3", runs: [run("test", { verdict: { passed: true, failed: [] } }), run("review", { verdict: "pass" }), run("ship", {}), run("release", {})] });
    const rows = checkRows({ pipeline: old, verifications: [], pr: null });
    expect(rows.map((r) => `${r.key}:${r.state}`)).toEqual(["verify:na", "test:ok", "review:ok", "stage:na", "pr:na"]);
    expect(rows[0]!.text).toBe("老流水线没有这一道");
    expect(rows[4]!.url).toBe("https://github.com/o/r/pull/3");
    expect(checksSummary(rows, old)).toMatchObject({ ok: 2, total: 2 });
  });
  test("这一轮在做：计划 > 工具 > 思考 > 流式尾巴", () => {
    expect(nowDoing({ plan: [{ text: "写测试", status: "in_progress" }], lastTool: { name: "Read", text: "a.ts" } })).toBe("写测试");
    expect(nowDoing({ lastTool: { name: "Read", text: "src/a.ts\n...更多" } })).toBe("Read src/a.ts");
    expect(nowDoing({ thinking: true })).toBe("思考中");
    expect(nowDoing({ partial: "  正在写 " })).toBe("正在写");
    expect(nowDoing({})).toBe("");
  });
});

describe("汇报卡不重复对话里的答复（W17）", () => {
  const seg = (start: number, main: number[]) => ({ start, main, process: [], running: false }) as any;
  const model = { msgs: [{ role: "user", text: "问" }, { role: "assistant", text: "结论先说：A。\n\n## 细节\n\nB" }, { role: "user", text: "再问" }, { role: "assistant", text: "第二答" }] as any, segs: [seg(0, [0, 1]), seg(2, [2, 3])] };
  test("正文就是某条回复（空白差异不算）→ 那条的下标；不是任何回复 → -1", () => {
    expect(duplicateReplyIndex("第二答", model)).toBe(3);
    expect(duplicateReplyIndex("结论先说：A。\n\n## 细节\n\n B ", model)).toBe(1);
    expect(duplicateReplyIndex("实现段的小结", model)).toBe(-1);
    expect(duplicateReplyIndex("", model)).toBe(-1);
    expect(duplicateReplyIndex("第二答", null)).toBe(-1);
    const longFull = `${"核查明细正文。".repeat(900)}末尾边界说明`;
    const longModel = { msgs: [{ role: "user", text: "核查" }, { role: "assistant", text: `${longFull}\n\n## 值得记住的\n- 内部备忘` }] as any, segs: [seg(0, [0, 1])] };
    expect(duplicateReplyIndex(longFull.slice(0, 6000), longModel)).toBe(1);
    expect(duplicateReplyIndex(longFull, longModel)).toBe(1);
  });
  test("那条回复所在的段被折掉了（不在对话里画）→ 不算重复", () => {
    expect(duplicateReplyIndex("结论先说：A。\n\n## 细节\n\nB", model, 1)).toBe(-1);
    expect(duplicateReplyIndex("第二答", model, 1)).toBe(3);
  });
  test("leadOf：第一段正文，跳过开头标题与分隔线，代码块里的空行不拆段", () => {
    expect(leadOf("结论先说：A。\n\n## 细节\n\nB")).toEqual({ lead: "结论先说：A。", more: true });
    expect(leadOf("## 结论\n\n---\n\n**做完了**，见下。\n\n- x")).toEqual({ lead: "**做完了**，见下。", more: true });
    expect(leadOf("只有一段")).toEqual({ lead: "只有一段", more: false });
    expect(leadOf("```\na\n\nb\n```\n\n后文")).toEqual({ lead: "```\na\n\nb\n```", more: true });
    expect(leadOf("## 只有标题")).toEqual({ lead: "## 只有标题", more: false });
  });
});

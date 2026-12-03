import { describe, expect, test } from "bun:test";
import { checkRows, checksApply, checksSummary, duplicateReplyIndex, editedFiles, headlineOf, leadOf, nowDoing, outcomeOf, prMetric, steps, testMetric } from "./card-model.ts";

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
  test("看退出码和出错数", () => {
    expect(outcomeOf({ status: "exited", exitCode: 1, hasConclusion: false, latestErrors: 0 })).toEqual({ glyph: "bad", text: "失败：退出码 1" });
    expect(outcomeOf({ hasConclusion: false, latestErrors: 2 }).glyph).toBe("bad");
    expect(outcomeOf({ hasConclusion: true, latestErrors: 2 })).toEqual({ glyph: "ok", text: "已答" });
  });
});

describe("检查页适不适用（W8 A5 / 评审 M8：先看任务自身事实，拿不准就照原样列缺项）", () => {
  const repo = (o: object = {}) => ({ dirty: 0, diffStat: "", pr: null, isWorktree: true, ...o });
  const base = { verifications: [] as any[], edited: false as boolean | null, diffstat: undefined as any, repo: repo() as any };
  test("只读问答（自己的 worktree 干净、diffstat 0、会话里没改过文件、没验证记录、没 PR）→ 不是编码任务", () => {
    expect(checksApply({ ...base, diffstat: { files: 0, add: 0, del: 0 } })).toBe(false);
  });
  test("主检出本来就脏：不能把只读问答判成编码任务，也不能拿它判「不是」——拿不准，照原样列缺项", () => {
    expect(checksApply({ ...base, repo: repo({ isWorktree: false, dirty: 7, diffStat: " 7 files changed" }) })).toBe(true);
    expect(checksApply({ ...base, repo: repo({ isWorktree: false }) })).toBe(true);
  });
  test("会话里改过文件 / 有验证记录 / 有 PR / worktree 里有改动：照旧列判据；会话截了头、仓库没读到也照旧列", () => {
    expect(checksApply({ ...base, edited: true })).toBe(true);
    expect(checksApply({ ...base, edited: null })).toBe(true);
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
  test("测试：看 verify 字段，没有就不画", () => {
    expect(testMetric([{ label: "bun test", scope: "bun test", ok: true }])).toMatchObject({ value: "bun test 通过", tone: "ok" });
    expect(testMetric([])).toBeNull();
  });
  test("PR：没有 → 未开；有 → #n 状态", () => {
    expect(prMetric(null)).toMatchObject({ value: "未开" });
    expect(prMetric({ number: 7, state: "OPEN", url: "https://github.com/a/b/pull/7" })).toMatchObject({ value: "#7 待合并", url: "https://github.com/a/b/pull/7" });
    expect(prMetric({ number: 7, state: "MERGED" })).toMatchObject({ value: "#7 已合并", tone: "ok" });
  });
  test("从会话验证记录与仓库状态汇总检查项", () => {
    const all = checkRows({ verifications: [{ label: "verify", scope: "verify", ok: true }, { label: "bun test", scope: "t", ok: true }, { label: "预发布", scope: "stage", ok: true }], pr: { number: 1, state: "MERGED" } });
    expect(all.find((r) => r.key === "pr")).toMatchObject({ state: "ok", text: "#1 已合并（CI 结果没有读数）" });
    expect(checksSummary(all)).toEqual({ ok: 4, total: 4, releasable: true, missing: [] });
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

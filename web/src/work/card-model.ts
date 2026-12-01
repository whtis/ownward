// 主区头卡（汇报卡 / 进行中卡）、流水线一行、面板「检查」页的纯逻辑（不碰 DOM，card-model.test.ts 直接测）。
// 只摆看得见的事实：结论只来自服务端投影（流水线 runs / artifacts、verify 字段、仓库状态），没有的读数就不画（DESIGN.md §10、SELF.md 规则 9）。
import { clipSmart } from "./headline-clip.ts";
import { segmentVerifications, type Verification } from "../conversation/split.ts";
import type { ConvModel } from "../conversation/view-model.ts";
import type { PipelineDetail, PipelineRunView, RepoStatus, WorkItem, WorkNode, WorkNodeState } from "../types.ts";

/** 翻译函数的形状（i18n.ts 的 t）；纯逻辑默认只做占位替换，组件传 t 进来拿英文 */
export type Tr = (k: string, ...a: Array<string | number>) => string;
export const fill: Tr = (k, ...a) => k.replace(/\{(\d+)\}/g, (m, i) => (a[Number(i)] !== undefined ? String(a[Number(i)]) : m));

/** 标题：headline（模型一句话）优先；没有就退回原话前 24 字（DESIGN.md §10：前端不截原话当标题，这只是兜底） */
export function headlineOf(it: Pick<WorkItem, "headline" | "title">): { title: string; sub: string } {
  const raw = String(it.title || "").replace(/\s+/g, " ").trim();
  const head = String(it.headline || "").replace(/\s+/g, " ").trim();
  if (head) return { title: head, sub: raw && raw !== head ? raw : "" };
  const c = clipSmart(raw, 24);   // 和列表 / 服务端同一套截法：不劈开标识符、不拆括号（A1）
  return c.clipped ? { title: `${c.text}…`, sub: raw } : { title: raw, sub: "" };
}

/** 全会话跑过的验证：每个 scope 只留最后一次（verify / 预发布这类卡头行、检查页都读它） */
export function allVerifications(model: Pick<ConvModel, "segs" | "msgs"> | null): Verification[] {
  if (!model) return [];
  const by = new Map<string, Verification>();
  for (const s of model.segs) for (const v of segmentVerifications(model.msgs, s)) { by.delete(v.scope); by.set(v.scope, v); }
  return [...by.values()];
}

/* ---------------- 流水线一行 / 进度行 ---------------- */
export type StepGlyph = "done" | "run" | "wait" | "bad" | "todo";
export type Step = { glyph: StepGlyph; label: string; n?: number };
const GLYPH: Record<WorkNodeState, StepGlyph> = { done: "done", running: "run", waiting: "wait", failed: "bad", pending: "todo", skipped: "todo" };
export const STEP_MARK: Record<StepGlyph, string> = { done: "✓", run: "●", wait: "◆", bad: "✕", todo: "○" };
/** 节点 → 步（跳过的不画；ship 叫 PR；等你的那一步写「，等你」） */
export function steps(nodes: WorkNode[] | undefined | null): Step[] {
  return (nodes || []).filter((n) => n.state !== "skipped").map((n) => ({ glyph: GLYPH[n.state] || "todo", label: n.stage === "ship" ? "PR" : n.label, ...((n.n || 0) > 1 ? { n: n.n } : {}) }));
}

/* ---------------- 汇报卡头行 ---------------- */
export type Outcome = { glyph: "ok" | "bad" | "wait"; text: string };
type Art = { verdict?: { passed: boolean; failed: string[] } | string; noTests?: boolean; issues?: unknown[]; summary?: string; files?: string[] };
const lastRun = (pl: PipelineDetail | null | undefined, pred: (r: PipelineRunView) => boolean) => pl ? [...pl.runs].reverse().find((r) => pred(r) && r.endedAt) : undefined;

/** 头行的结果：✓ 可发布 / ✓ 已上线 / ✓ 已答 / ◆ 等你 / ✕ 失败。没有流水线的任务看退出码与最近一轮有没有出错 */
export function outcomeOf(input: { pipeline: PipelineDetail | null | undefined; status?: string; exitCode?: number; hasConclusion: boolean; latestErrors: number }, tr: Tr = fill): Outcome {
  const pl = input.pipeline;
  if (pl) {
    if (pl.status === "done") return pl.released ? { glyph: "ok", text: tr("已上线") } : { glyph: "ok", text: tr("可发布") };
    if (pl.status === "answered") return { glyph: "ok", text: tr("已答") };
    if (pl.status === "waiting" || pl.status === "stopped") return { glyph: "wait", text: pl.note ? tr("停下了：{0}", pl.note) : tr("停下了，等你") };
    if (pl.status === "failed") return { glyph: "bad", text: pl.note ? tr("失败：{0}", pl.note) : tr("失败") };
  }
  if (input.status === "exited" && input.exitCode !== undefined && input.exitCode !== 0) return { glyph: "bad", text: tr("失败：退出码 {0}", input.exitCode) };
  if (!input.hasConclusion && input.latestErrors > 0) return { glyph: "bad", text: tr("失败：最近一轮 {0} 处出错", input.latestErrors) };
  return { glyph: "ok", text: tr("已答") };
}

/* ---------------- 指标行 ---------------- */
export type Metric = { key: "files" | "test" | "review" | "pr"; label: string; value: string; tone?: "ok" | "bad"; add?: number; del?: number; url?: string; note?: string };
export function testMetric(pl: PipelineDetail | null | undefined, verifications: Verification[], tr: Tr = fill): Metric | null {
  const test = lastRun(pl, (r) => r.stage === "test");
  const ta = (test?.artifacts || {}) as Art;
  if (test && ta.verdict && typeof ta.verdict === "object") return ta.verdict.passed ? { key: "test", label: "测试", value: tr("通过"), tone: "ok" } : { key: "test", label: "测试", value: tr("没过：{0}", ta.verdict.failed.join("、")), tone: "bad" };
  if (test && ta.noTests) return { key: "test", label: "测试", value: tr("项目没有可跑的测试") };
  const v = verifications.find((x) => /test|spec|jest|vitest|pytest|mocha/i.test(`${x.label} ${x.scope}`));
  if (v) return v.ok === true ? { key: "test", label: "测试", value: tr("{0} 通过", v.label), tone: "ok" } : v.ok === false ? { key: "test", label: "测试", value: tr("{0} 失败", v.label), tone: "bad" } : { key: "test", label: "测试", value: tr("{0} 看不出结果", v.label) };
  return null;
}
export function reviewMetric(pl: PipelineDetail | null | undefined, tr: Tr = fill): Metric | null {
  const review = lastRun(pl, (r) => r.stage === "review");
  if (!review) return null;
  const ra = (review.artifacts || {}) as Art;
  if (ra.verdict === "pass") return { key: "review", label: "评审", value: tr("通过"), tone: "ok", ...(review.model ? { note: review.model } : {}) };
  if (ra.verdict === "changes") return { key: "review", label: "评审", value: tr("要改 {0} 条", ra.issues?.length || 0), tone: "bad", ...(review.model ? { note: review.model } : {}) };
  return { key: "review", label: "评审", value: review.outcome === "done" ? tr("完成") : review.outcome };
}
export function prMetric(pr: RepoStatus["pr"] | undefined, prUrl?: string, tr: Tr = fill): Metric {
  if (!pr) return prUrl ? { key: "pr", label: "PR", value: tr("已开"), url: prUrl } : { key: "pr", label: "PR", value: tr("未开") };
  const state = tr(pr.isDraft ? "草稿" : pr.state === "MERGED" ? "已合并" : pr.state === "CLOSED" ? "已关闭" : "待合并");
  return { key: "pr", label: "PR", value: `#${pr.number} ${state}`, ...(pr.state === "MERGED" ? { tone: "ok" as const } : {}), ...(pr.url ? { url: pr.url } : {}) };
}

/* ---------------- 检查页：可发布判据 ---------------- */
// 走了编码流水线的任务：五行全部读流水线各段的记录（verify / CI / 预发布是 Kernel 自己跑的，见 src/pipeline-runner.ts runGate）。
// 不适用的（项目没登记命令、PR 没有检查、设置里跳过了评审）是 na：不计入 n/total，也不进「还差」。
// 没走流水线、但会话里改过文件的任务：照旧从会话记录里找验证读数，只作参考（顶上不写「还差」）。
export type CheckState = "ok" | "bad" | "none" | "na";
export type CheckRow = { key: "verify" | "test" | "review" | "stage" | "pr"; label: string; state: CheckState; text: string; url?: string };
/** 这件事有没有走编码流水线（判过只答 / 只办的不算：没有改代码那几段） */
export const pipelineChecks = (pl: PipelineDetail | null | undefined): pl is PipelineDetail => !!pl && pl.route !== "answer" && pl.route !== "do";
export function checkRows(input: { pipeline: PipelineDetail | null | undefined; verifications: Verification[]; pr: RepoStatus["pr"] | undefined; prUrl?: string }, tr: Tr = fill): CheckRow[] {
  if (pipelineChecks(input.pipeline)) return pipelineRows(input.pipeline, input.prUrl, tr);
  const vs = input.verifications;
  const byRe = (re: RegExp) => vs.find((x) => re.test(`${x.label} ${x.scope}`));
  const fromV = (key: CheckRow["key"], label: string, v: Verification | undefined): CheckRow =>
    !v ? { key, label, state: "none", text: tr("没跑") } : v.ok === true ? { key, label, state: "ok", text: tr("{0} 通过", v.label) } : v.ok === false ? { key, label, state: "bad", text: tr("{0} 失败", v.label) } : { key, label, state: "none", text: tr("{0} 看不出结果", v.label) };
  const test = testMetric(input.pipeline, vs, tr);
  const review = reviewMetric(input.pipeline, tr);
  const pr = prMetric(input.pr, input.prUrl, tr);
  const prNone = !input.pr && !input.prUrl;
  return [
    fromV("verify", "verify", byRe(/verify/i)),
    !test ? { key: "test", label: "测试", state: "none", text: tr("没跑") } : { key: "test", label: "测试", state: test.tone === "ok" ? "ok" : test.tone === "bad" ? "bad" : "none", text: test.value },
    !review ? { key: "review", label: "评审", state: "none", text: tr("没评审") } : { key: "review", label: "评审", state: review.tone === "ok" ? "ok" : review.tone === "bad" ? "bad" : "none", text: review.value + (review.note ? ` · ${review.note}` : "") },
    fromV("stage", "预发布", byRe(/预发布|stag(e|ing)/i)),
    { key: "pr", label: "PR CI", state: pr.tone === "ok" ? "ok" : input.pr?.state === "CLOSED" ? "bad" : "none", text: prNone ? pr.value : tr("{0}（CI 结果没有读数）", pr.value), ...(pr.url ? { url: pr.url } : {}) },
  ];
}
/** 有流水线：每一行读这一轮（最近一次追加起）这一段最后一次的记录；还没轮到 = 「还没到」（计入分母：这是还没做完） */
function pipelineRows(pl: PipelineDetail, prUrl: string | undefined, tr: Tr): CheckRow[] {
  const from = Math.max(0, pl.runs.findLastIndex((r) => !!r.followUp)), lap = pl.runs.slice(from);
  const lastOf = (stage: string) => [...lap].reverse().find((r) => r.stage === stage);
  const skipped = (stage: string) => pl.nodes.find((n) => n.stage === stage)?.state === "skipped";
  // 老流水线（这一轮没有 verify 记录就已经交付了）：那时还没有 verify / CI / 预发布这三道
  const legacy = lap.some((r) => r.stage === "ship") && !lap.some((r) => r.stage === "verify");
  /** 这一段的通用状态：没有记录 / 在跑 / 没跑完；返回 null = 跑完了，交给各行自己读产物 */
  const pending = (key: CheckRow["key"], label: string, r: PipelineRunView | undefined, skipText: string): CheckRow | null => {
    if (!r && legacy && key !== "test" && key !== "review") return { key, label, state: "na", text: tr("老流水线没有这一道") };
    if (!r) return skipped(key === "pr" ? "ci" : key) ? { key, label, state: "na", text: tr(skipText) } : { key, label, state: "none", text: tr("还没到") };
    if (!r.endedAt) return { key, label, state: "none", text: tr("正在跑") };
    if (r.outcome !== "done") return { key, label, state: "bad", text: r.summary ? tr("没跑完：{0}", r.summary) : tr("没跑完（{0}）", r.outcome || "?") };
    return null;
  };
  type Cmd = { skipped?: boolean; reason?: string; passed?: boolean; command?: string; exitCode?: number | null };
  const cmdRow = (key: "verify" | "stage", label: string): CheckRow => {
    const r = lastOf(key), early = pending(key, label, r, "这一轮没走这一段");
    if (early) return early;
    const a = (r!.artifacts || {}) as Cmd;
    if (a.skipped) return { key, label, state: "na", text: a.reason ? tr(a.reason) : tr("跳过了") };
    if (a.passed) return { key, label, state: "ok", text: tr("{0} 通过", a.command || label) };
    return { key, label, state: "bad", text: typeof a.exitCode === "number" ? tr("{0} 没过（退出码 {1}）", a.command || label, a.exitCode) : tr("{0} 没跑起来", a.command || label) };
  };
  const testRow = (): CheckRow => {
    const r = lastOf("test"), early = pending("test", "测试", r, "这一轮没走这一段");
    if (early) return early;
    const m = testMetric({ ...pl, runs: [r!] }, [], tr);
    return { key: "test", label: "测试", state: m?.tone === "ok" ? "ok" : m?.tone === "bad" ? "bad" : "none", text: m?.value ?? tr("没认出测试结果") };
  };
  const reviewRow = (): CheckRow => {
    const r = lastOf("review"), early = pending("review", "评审", r, "设置里跳过了");
    if (early) return early;
    const m = reviewMetric({ ...pl, runs: [r!] }, tr)!;
    return { key: "review", label: "评审", state: m.tone === "ok" ? "ok" : m.tone === "bad" ? "bad" : "none", text: m.value + (m.note ? ` · ${m.note}` : "") };
  };
  const ciRow = (): CheckRow => {
    const r = lastOf("ci"), url = String((r?.artifacts as { url?: string } | undefined)?.url || pl.prUrl || prUrl || "");
    const withUrl = (row: CheckRow): CheckRow => (url ? { ...row, url } : row);
    if (r && !r.endedAt) return withUrl({ key: "pr", label: "PR CI", state: "none", text: tr("等 CI 结果") });
    const early = pending("pr", "PR CI", r, "这一轮没走这一段");
    if (early) return withUrl(early);
    const a = (r!.artifacts || {}) as { state?: string; failed?: string[] };
    if (a.state === "pass") return withUrl({ key: "pr", label: "PR CI", state: "ok", text: tr("CI 全过") });
    if (a.state === "fail") return withUrl({ key: "pr", label: "PR CI", state: "bad", text: tr("CI 没过：{0}", (a.failed || []).join("、")) });
    return withUrl({ key: "pr", label: "PR CI", state: "na", text: url ? tr("这个 PR 没有检查（仓库没配 CI）") : tr("没有 PR（远端不是 GitHub）") });
  };
  return [cmdRow("verify", "verify"), testRow(), reviewRow(), cmdRow("stage", "预发布"), ciRow()];
}
/** 页签尾随 n/n 与顶部那一句：流水线说 done 就是「可发布」（等你放行）；否则全 ✓ 才算，差的逐个点名。
 *  不适用（na）的不计数。fromSession = 读数是从会话记录里找的，只作参考：没走编码流水线（noCode = 走了流水线但判成只答 / 只办，不改代码） */
export function checksSummary(rows: CheckRow[], pipeline: PipelineDetail | null | undefined): { ok: number; total: number; releasable: boolean; missing: string[]; fromSession: boolean; noCode: boolean } {
  const counted = rows.filter((r) => r.state !== "na");
  const ok = counted.filter((r) => r.state === "ok").length;
  const missing = counted.filter((r) => r.state !== "ok").map((r) => r.label);
  const releasable = pipeline?.status === "done" || missing.length === 0;
  return { ok, total: counted.length, releasable, missing, fromSession: !pipelineChecks(pipeline), noCode: !!pipeline && !pipelineChecks(pipeline) };
}

/** 会话里有没有改文件的工具调用（Edit / Write / MultiEdit / NotebookEdit、Codex 的 apply_patch）。会话被 tail 截了头就说不准 → null */
const EDIT_TOOLS = /^(Edit|Write|MultiEdit|NotebookEdit|apply_patch)$/;
export function editedFiles(model: Pick<ConvModel, "msgs" | "truncated"> | null | undefined): boolean | null {
  if (!model) return null;
  if (model.msgs.some((m) => m.role === "tool" && EDIT_TOOLS.test(String(m.name || "")))) return true;
  return model.truncated ? null : false;
}
/**
 * 检查页适不适用（W8 A5，评审 M8 返修，DESIGN §11.2）。先看任务自身的事实，工作区 diff 只作兜底，**拿不准就照原样列缺项**
 * （宁可多显示「还差 verify」，不许把它藏掉）：
 *   适用 ← 改代码的流水线（route 不是 answer / do）、有验证记录、有 PR、会话里改过文件；
 *   不适用 ← 没有以上任何一样，且（流水线判过只答 / 只办，或者这件事在自己的 worktree 里、干净、相对派发时的基线没有改动）；
 *   其余（会话截了头、仓库状态没读到、跑在主检出——主检出本来就脏，不能拿它的 diff 判只读问答是编码任务，也不能拿它的干净判不是）→ 适用。
 */
export function checksApply(input: {
  pipeline: PipelineDetail | null | undefined; verifications: Verification[]; edited: boolean | null;
  diffstat?: { files?: number; add: number; del: number } | null; repo: Pick<RepoStatus, "dirty" | "diffStat" | "pr" | "isWorktree"> | null | undefined; prUrl?: string;
}): boolean {
  const pl = input.pipeline;
  if (pl && pl.route !== "answer" && pl.route !== "do") return true;
  if (input.verifications.length || input.prUrl || input.repo?.pr || input.edited !== false) return true;
  if (pl) return false;   // 流水线判过只答 / 只办，会话里也没改过文件
  const d = input.diffstat, repo = input.repo;
  if (!repo || !repo.isWorktree) return true;
  return repo.dirty > 0 || !!String(repo.diffStat || "").trim() || !!(d && (d.add || d.del || d.files));
}

/** 「这一轮在做」：计划里进行中的那条 > 正在跑的工具 > 思考中 > 流式输出的尾巴 */
export function nowDoing(input: { plan?: { text: string; status: string }[]; lastTool?: { name?: string; text?: string } | null; thinking?: boolean; partial?: string }): string {
  const p = (input.plan || []).find((x) => x.status === "in_progress");
  if (p?.text) return p.text.replace(/\s+/g, " ").slice(0, 120);
  if (input.lastTool) return `${input.lastTool.name || "tool"} ${String(input.lastTool.text || "").split("\n")[0]}`.trim().slice(0, 120);
  if (input.thinking) return "思考中";
  const partial = String(input.partial || "").replace(/\s+/g, " ").trim();
  return partial ? partial.slice(-120) : "";
}

/** 汇报正文和对话里某条回复是同一段话（不走流水线的任务：正文就是最后一条答复）时，那条回复在 msgs 里的下标；没有返回 -1。
 *  只认还画在对话里的段（更早的段被 segLimit 折掉了，就不算重复，卡里照旧给全文） */
export function duplicateReplyIndex(body: string, model: Pick<ConvModel, "msgs" | "segs"> | null | undefined, visibleFrom = 0): number {
  const norm = (x: string) => x.replace(/\s+/g, " ").trim();
  const stripMemo = (x: string) => x.replace(/\n[#*\s]*值得记住的[\s\S]*$/, "");
  const b = norm(body);
  if (!b || !model) return -1;
  const clippedPrefix = b.endsWith("…") && b.length >= 200 ? norm(b.slice(0, -1)) : "";
  const same = (raw: string) => {
    const full = norm(raw);
    if (!full) return false;
    if (full === b || norm(stripMemo(raw)) === b) return true;
    if (b.length >= 1000 && full.startsWith(b)) return true;
    return !!clippedPrefix && full.startsWith(clippedPrefix);
  };
  for (let k = model.segs.length - 1; k >= Math.max(0, visibleFrom); k--) {
    const hit = [...model.segs[k].main].reverse().find((i) => model.msgs[i]?.role === "assistant" && same(model.msgs[i].text || ""));
    if (hit !== undefined) return hit;
  }
  return -1;
}

/** 汇报卡的摘要：第一段正文（跳过开头的标题、分隔线；代码块不拆）。整段话只有这一段时 more=false */
export function leadOf(md: string): { lead: string; more: boolean } {
  const blocks: string[] = [];
  let cur: string[] = [], fence = false;
  for (const line of md.replace(/\r\n/g, "\n").split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    if (!fence && !line.trim()) { if (cur.length) blocks.push(cur.join("\n")), cur = []; continue; }
    cur.push(line);
  }
  if (cur.length) blocks.push(cur.join("\n"));
  const i = blocks.findIndex((b) => !/^\s*(#{1,6}\s|([-*_])\s*\2\s*\2[\s\-*_]*$)/.test(b));
  if (i < 0) return { lead: md.trim(), more: false };
  return { lead: blocks[i].trim(), more: blocks.length > i + 1 };
}

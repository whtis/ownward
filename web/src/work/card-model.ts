// 主区头卡（汇报卡 / 进行中卡）、步骤一行的纯逻辑（不碰 DOM，card-model.test.ts 直接测）。
// 只摆看得见的事实：结论只来自服务端投影（verify 字段、仓库状态），没有的读数就不画（DESIGN.md §10、SELF.md 规则 9）。
import { clipSmart } from "./headline-clip.ts";
import { segmentVerifications, type Verification } from "../conversation/split.ts";
import type { ConvModel } from "../conversation/view-model.ts";
import type { RepoStatus, WorkItem, WorkNode, WorkNodeState } from "../types.ts";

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

/** 全会话跑过的验证：每个 scope 只留最后一次（汇报卡指标行读它） */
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

/** 头行的结果：优先看显式轮次终态与退出码；仅有普通过程工具试错而本轮正常收口时不误判失败 */
export function outcomeOf(
  input: {
    status?: string;
    exitCode?: number;
    hasConclusion: boolean;
    latestErrors: number;
    turnEndType?: string | null;
    systemErrors?: number;
    failedVerifies?: number;
  },
  tr: Tr = fill,
): Outcome {
  if (input.status === "exited" && input.exitCode !== undefined && input.exitCode !== 0) return { glyph: "bad", text: tr("失败：退出码 {0}", input.exitCode) };
  if (input.turnEndType === "unknown-outcome") return { glyph: "wait", text: tr("结果待核实") };
  if (input.turnEndType === "failed") return { glyph: "bad", text: tr("失败：本轮异常退出") };
  if (input.turnEndType === "interrupted") return { glyph: "wait", text: tr("已中断") };
  if (!input.hasConclusion) {
    if ((input.systemErrors || 0) > 0) return { glyph: "bad", text: tr("失败：最近一轮 {0} 处出错", input.systemErrors!) };
    if ((input.failedVerifies || 0) > 0) return { glyph: "bad", text: tr("验证未通过") };
    if (input.systemErrors === undefined && input.latestErrors > 0) return { glyph: "bad", text: tr("失败：最近一轮 {0} 处出错", input.latestErrors) };
  }
  return { glyph: "ok", text: tr("已答") };
}

/* ---------------- 指标行 ---------------- */
export type Metric = { key: "files" | "test" | "pr"; label: string; value: string; tone?: "ok" | "bad"; add?: number; del?: number; url?: string; note?: string };
export function testMetric(verifications: Verification[], tr: Tr = fill): Metric | null {
  const v = verifications.find((x) => /test|spec|jest|vitest|pytest|mocha/i.test(`${x.label} ${x.scope}`));
  if (v) return v.ok === true ? { key: "test", label: "测试", value: tr("{0} 通过", v.label), tone: "ok" } : v.ok === false ? { key: "test", label: "测试", value: tr("{0} 失败", v.label), tone: "bad" } : { key: "test", label: "测试", value: tr("{0} 看不出结果", v.label) };
  return null;
}
export function prMetric(pr: RepoStatus["pr"] | undefined, prUrl?: string, tr: Tr = fill): Metric {
  if (!pr) return prUrl ? { key: "pr", label: "PR", value: tr("已开"), url: prUrl } : { key: "pr", label: "PR", value: tr("未开") };
  const state = tr(pr.isDraft ? "草稿" : pr.state === "MERGED" ? "已合并" : pr.state === "CLOSED" ? "已关闭" : "待合并");
  return { key: "pr", label: "PR", value: `#${pr.number} ${state}`, ...(pr.state === "MERGED" ? { tone: "ok" as const } : {}), ...(pr.url ? { url: pr.url } : {}) };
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

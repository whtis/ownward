// 主助手当前轮次实时进度的纯逻辑（不碰 DOM，turn-progress.test.ts 直接测）。
// 文案全部走传入的 tr（组件传 i18n t），确保中英文 100% 覆盖且纯函数可单测。
import type { AssistantActiveTurn, AssistantTurnStep } from "../types.ts";
import { elapsedText } from "./model.ts";

export type Tr = (key: string, ...args: Array<string | number>) => string;
const zh: Tr = (key, ...args) => key.replace(/\{(\d+)\}/g, (m, i) => (args[Number(i)] !== undefined ? String(args[Number(i)]) : m));

const TOOL_HEADLINES: Record<string, string> = {
  list_roles: "正在查阅在岗角色",
  list_tasks: "正在查看最近任务",
  dispatch_task: "正在派发任务",
  follow_task: "正在追加到任务",
  ask_user: "正在整理问题卡",
  propose_role: "正在提交角色建议",
  publish_share: "正在生成分享页面",
  list_shares: "正在查看分享列表",
  debate_plan: "正在双脑推演",
  git_hygiene_scan: "正在巡检仓库状态",
  open_room: "正在协调协作室",
  upgrade_task_to_room: "正在协调协作室",
  list_rooms: "正在协调协作室",
  Read: "正在查阅记忆",
  Grep: "正在搜索记忆",
  Glob: "正在搜索记忆",
  LS: "正在搜索记忆",
  WebSearch: "正在联网查阅",
  WebFetch: "正在联网查阅",
};

const TOOL_STEP_LABELS: Record<string, string> = {
  list_roles: "查阅角色",
  list_tasks: "查看任务",
  dispatch_task: "派发任务",
  follow_task: "追加任务",
  ask_user: "整理问题",
  propose_role: "角色建议",
  publish_share: "生成分享",
  list_shares: "查看分享",
  debate_plan: "双脑推演",
  git_hygiene_scan: "巡检仓库",
  open_room: "开协作室",
  upgrade_task_to_room: "升协作室",
  list_rooms: "查协作室",
  Read: "查阅记忆",
  Grep: "搜索记忆",
  Glob: "查找记忆",
  LS: "列出目录",
  WebSearch: "联网搜索",
  WebFetch: "抓取网页",
};

export function compactTokenText(tokens?: number): string {
  if (!tokens || !Number.isFinite(tokens) || tokens <= 0) return "";
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}k`;
  return String(Math.round(tokens));
}

export function activeTurnHeadline(active: AssistantActiveTurn, stopping: boolean, tr: Tr = zh): { title: string; detail?: string } {
  if (stopping) return { title: tr("正在停止本轮…") };
  if (active.waiting) return { title: tr("本轮等待你决定") };
  if (active.phase === "tool" && active.currentTool?.tool) {
    const tool = active.currentTool.tool;
    const known = TOOL_HEADLINES[tool];
    const title = known
      ? tr(known)
      : tool.startsWith("shift_") ? tr("正在处理定时任务")
      : tr("正在调用 {0}", tool);
    return { title, ...(active.currentTool.detail ? { detail: active.currentTool.detail } : {}) };
  }
  if (active.phase === "responding") return { title: tr("正在生成回复…") };
  if (active.phase === "thinking") return { title: tr("正在深度思考…") };
  return { title: tr("本轮正在处理") };
}

export function stepRowVerb(step: Pick<AssistantTurnStep, "tool">, tr: Tr = zh): string {
  const known = TOOL_STEP_LABELS[step.tool];
  if (known) return tr(known);
  if (step.tool.startsWith("shift_")) return tr("定时任务");
  return step.tool;
}

export interface ActiveTurnMeta {
  elapsed: string;
  steps: string;
  errors: string;
  heartbeat: string;
  heartbeatQuiet: boolean;
  context: string;
}

export function activeTurnMeta(active: AssistantActiveTurn, now: number, tr: Tr = zh): ActiveTurnMeta {
  const startedMs = active.startedAt ? Date.parse(active.startedAt) : NaN;
  const elapsedMs = Number.isFinite(startedMs) ? Math.max(0, now - startedMs) : 0;
  const elapsed = Number.isFinite(startedMs) && elapsedMs >= 1_000 ? tr("已用 {0}", elapsedText(elapsedMs, tr)) : "";

  const count = active.stepCount ?? 0;
  const steps = count > 0
    ? (active.phase === "tool" ? tr("第 {0} 步", count) : tr("已完成 {0} 步", count))
    : "";

  const errCount = active.errorCount ?? 0;
  const errors = errCount > 0 ? tr("{0} 处出错", errCount) : "";

  let heartbeat = "";
  let heartbeatQuiet = false;
  if (!active.waiting && active.lastEventAt) {
    const lastMs = Date.parse(active.lastEventAt);
    if (Number.isFinite(lastMs)) {
      const gapMs = Math.max(0, now - lastMs);
      if (active.phase === "thinking" && gapMs >= 15_000) {
        heartbeat = tr("等待模型返回已 {0}", elapsedText(gapMs, tr));
      } else if (gapMs >= 60_000) {
        heartbeat = tr("已 {0} 无新事件", elapsedText(gapMs, tr));
        heartbeatQuiet = true;
      } else if (gapMs >= 5_000) {
        heartbeat = tr("{0}前有进展", elapsedText(gapMs, tr));
      } else {
        heartbeat = tr("刚刚有进展");
      }
    }
  }

  const ctx = compactTokenText(active.contextTokens);
  const context = [
    active.model || "",
    active.effort || "",
    ctx ? tr("上下文 {0}", ctx) : "",
  ].filter(Boolean).join(" · ");

  return { elapsed, steps, errors, heartbeat, heartbeatQuiet, context };
}

export function activeTurnCompactSummary(active: AssistantActiveTurn, now: number, tr: Tr = zh): string {
  const head = activeTurnHeadline(active, false, tr);
  const meta = activeTurnMeta(active, now, tr);
  const main = head.detail ? `${head.title} · ${head.detail}` : head.title;
  return [main, meta.steps, meta.elapsed, meta.heartbeat].filter(Boolean).join(" · ");
}

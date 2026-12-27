// 工具组折叠：旧 web/feed.js 的 foldToolRuns / isToolError / toolRunSubtitle / feedWindow 原样移植成 TS（语义一个字不改）。
// 为什么要移植而不是重写：同一个会话在 web 和手机上折法不同，等于给了用户两个事实（SELF.md 规则 12）。
// 预期表在 web/src/conversation/split.test.ts（安卓 FeedTest.kt、iOS SplitTests.swift 同表），改规则时三端一起改。
// 只有纯逻辑、不碰 DOM。

export type SessionReceiptStatus =
  | "running"
  | "waiting_idle"
  | "shipped"
  | "staged"
  | "pr_opened"
  | "pushed"
  | "skipped"
  | "shelved"
  | "decided"
  | "failed";

export type SessionReceipt = {
  id: string;
  kind: "delivery" | "signoff";
  taskId: string;
  sessionId?: string;
  decisionId?: string;
  actionId?: string;
  jobId?: string;
  title: string;
  choiceLabel: string;
  actedAt: string;
  via?: string;
  reason?: string;
  action?: "stage-ship" | "stage" | "pr" | "push" | "skip";
  status: SessionReceiptStatus;
  phase?: string;
  updatedAt?: string;
  endedAt?: string;
  branch?: string;
  targetBranch?: string;
  commitSha?: string;
  pushed?: boolean;
  deployed?: boolean;
  previewUrl?: string;
  prUrl?: string;
  failureStage?: string;
  errorSummary?: string;
  summary?: string;
};

export type ToolOutcome = "ok" | "error" | "partial" | "denied" | "unknown";

export type Msg = {
  quoteId?: string;
  quote?: import("./reply.ts").MessageQuote;
  role: string;
  name?: string;
  text?: string;
  ts?: string;
  images?: string[];
  callId?: string;
  toolName?: string;
  outcome?: ToolOutcome;
  exitCode?: number;
  editedPaths?: string[];
  verify?: { label: string; scope?: string; ok: boolean | null; trust?: string };
  receipt?: SessionReceipt;
  [k: string]: unknown;
};
export type FoldItem<M = Msg> = { index: number; msg: M; msgs?: undefined } | { index: number; msgs: M[]; msg?: undefined };
export type ErrorGroupChunk<M = Msg> =
  | { kind: "item"; offset: number; msg: M }
  | { kind: "collapsed"; offset: number; msgs: M[]; position: "before" | "between" | "after" };

/**
 * 把连续的工具调用折成一组。少于 minRun 条不折；图片行是内容不是过程，遇到就断组，绝不重排顺序。
 * 返回项要么是 {index, msg}（单条），要么是 {index, msgs}（一组）；index 是原列表里的正序起点，作展开状态的 key。
 * 两条不变量（有测试盯着）：index 唯一且严格递增；逐项展开还原就是原列表。
 */
const isInlineContentTool = (name?: string) => name === "image" || name === "AskUserQuestion" || name === "ask_question";

export function foldToolRuns<M extends Msg>(msgs: M[], minRun = 3): FoldItem<M>[] {
  const foldable = (i: number) => msgs[i].role === "tool" && !isInlineContentTool(msgs[i].name);
  const out: FoldItem<M>[] = [];
  for (let i = 0; i < msgs.length;) {
    if (!foldable(i)) { out.push({ index: i, msg: msgs[i] }); i++; continue; }
    let j = i + 1;
    while (j < msgs.length && foldable(j)) j++;
    if (j - i >= minRun) out.push({ index: i, msgs: msgs.slice(i, j) });
    else for (let k = i; k < j; k++) out.push({ index: k, msg: msgs[k] });
    i = j;
  }
  return out;
}

/** 失败的工具行：优先认结构化 outcome（error / partial / denied），无 outcome 的旧日志退回 ⚠️ / ⛔ 前缀 */
export const isToolError = (m: Pick<Msg, "name" | "outcome">): boolean =>
  m.outcome === "error" || m.outcome === "partial" || m.outcome === "denied"
  || (!m.outcome && /^(⚠️|⛔)/.test(m.name || ""));

/** 工具展示名：优先规范 toolName，否则去掉 ⚠️ / ⛔ 前缀，空名退回 "tool" */
export const toolDisplayName = (m: Pick<Msg, "name" | "toolName">): string => {
  const tn = (m.toolName || "").trim();
  if (tn) return tn;
  const cleaned = (m.name || "").replace(/^(⚠️|⛔)\s*/, "").trim();
  return cleaned || (m.name || "").trim() || "tool";
};

/** 统计一组工具消息的调用数：有 callId 时按 callId 去重（调用行 + 回包行 + 验证行 = 1 次调用），无 callId 时按记录数计 */
export function countToolGroup(msgs: readonly Pick<Msg, "callId">[]): { count: number; hasCallIds: boolean } {
  let hasCallIds = false;
  const seen = new Set<string>();
  let unkeyed = 0;
  for (const m of msgs) {
    const id = (m.callId || "").trim();
    if (id) { hasCallIds = true; seen.add(id); }
    else unkeyed++;
  }
  return { count: hasCallIds ? seen.size + unkeyed : msgs.length, hasCallIds };
}

/** 失败工具组展开时的原序分区：所有错误行直接原位露出，周围 ≥ minFoldRun 条非错误记录折成可点展开的段（绝不重排顺序，规则 12） */
export function partitionErrorGroup<M extends Msg>(msgs: M[], minFoldRun = 3): ErrorGroupChunk<M>[] {
  const out: ErrorGroupChunk<M>[] = [];
  const errIndices: number[] = [];
  for (let i = 0; i < msgs.length; i++) if (isToolError(msgs[i]!)) errIndices.push(i);
  if (!errIndices.length) return msgs.map((msg, offset) => ({ kind: "item", offset, msg }));
  const firstErr = errIndices[0]!;
  const lastErr = errIndices[errIndices.length - 1]!;
  for (let i = 0; i < msgs.length;) {
    if (isToolError(msgs[i]!)) { out.push({ kind: "item", offset: i, msg: msgs[i]! }); i++; continue; }
    let j = i + 1;
    while (j < msgs.length && !isToolError(msgs[j]!)) j++;
    if (j - i >= minFoldRun) {
      const position: "before" | "between" | "after" = j <= firstErr ? "before" : i > lastErr ? "after" : "between";
      out.push({ kind: "collapsed", offset: i, msgs: msgs.slice(i, j), position });
    } else {
      for (let k = i; k < j; k++) out.push({ kind: "item", offset: k, msg: msgs[k]! });
    }
    i = j;
  }
  return out;
}

/** 折叠组收起时的副标题：还在跑显示当前这条（一眼看出卡在哪），跑完了显示这段都干了什么 */
export function toolRunSubtitle(msgs: Msg[], live: boolean): string {
  if (!msgs.length) return "";
  if (live) {
    const last = msgs[msgs.length - 1];
    return `${last.name || "tool"} ${(last.text || "").split("\n")[0]}`.trim();
  }
  const counts = new Map<string, number>();
  const seenCallIds = new Set<string>();
  for (const m of msgs) {
    if (isToolError(m)) continue;
    const id = (m.callId || "").trim();
    if (id) {
      if (seenCallIds.has(id)) continue;
      seenCallIds.add(id);
    }
    const label = m.toolName?.trim() || m.name || "tool";
    counts.set(label, (counts.get(label) || 0) + 1);
  }
  const kinds = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  return kinds.slice(0, 3).map(([n, c]) => (c > 1 ? `${n} ×${c}` : n)).join(" · ") + (kinds.length > 3 ? " …" : "");
}

/** 渲染窗口：只铺最后 limit 项（按折叠后的项算，组是整体）。长会话整块重建会把标签页的 JS 堆撑爆 */
export function feedWindow<T>(feed: T[], limit: number): { hidden: number; items: T[] } {
  if (!(limit > 0) || feed.length <= limit) return { hidden: 0, items: feed };
  return { hidden: feed.length - limit, items: feed.slice(feed.length - limit) };
}

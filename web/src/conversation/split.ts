// 主对话 / 过程分层：旧 web/feed.js 的 splitConversation / segmentEdits / segmentVerifications 原样移植（规则表见
// docs/design/wechat-desktop/PLAN.md「一期拆分规则」，用例表 split.test.ts，三端同表——规则 12：几份实现必须一份预期）。
//
// 主对话只放「输入」和「输出」：你说的话、每一段最后的回复、截图、真错误、换引擎 / 分叉的分隔线、角色主会话的结论与目录变脏。
// 思考、工具调用、中途旁白、系统消息全部进过程。按 user 消息切段；首句之前的系统消息并进第一段。
// assistant 什么时候算输出：到下一句 user / 失败之前它后面再没有工具调用，且这一段已经结束；段还在跑就先进过程，
// 跑完结论才落到主对话（例外 paused：停下来等人 / 等后台汇报时 agent 刚说的那句留在主对话）。
// 失败永远留在主对话（规则 9）；本轮后台任务的通知投影成 name=background（进过程、不计出错、仍是分界），遗留 / 超时的是 name=warning；
// 更早的投影是 ⚠️ + name=error，isBgDone 兜底。
// 下面的计数（过程入口「思考 N 次 · 步数 · 用时 · ⚠ 出错」）也只从这里出，主对话入口、状态条、抽屉页签用的是同一个数。
import { isToolError, type Msg } from "./fold.ts";

export type TurnEnd = { type: string; at: string; commandId?: string; reason?: string };
export type Segment = {
  start: number;
  main: number[];
  process: number[];
  tools: number;
  toolCalls: number;
  hasCallIds: boolean;
  thinking: number;
  errors: number;
  systemErrors: number;
  toolErrors: number;
  running: boolean;
};
type Building = Segment & { userSeen?: boolean; replied?: boolean; held?: number[]; seenCallIds: Set<string>; seenErrCallIds: Set<string> };

const isBgDoneText = (text?: string) => /后台任务 \S+ → (completed|success|succeeded|done)(?![\w-])/.test(text || "");
const isFailureSystemMsg = (m: { role: string; name?: string; text?: string }) => m.role === "system" && !isBgDoneText(m.text) && (
  m.name === "error" || (!m.name && (/^(⚠️|⛔|⌛)/.test(m.text || "") || /本轮失败|进程退出 \(code -?\d+\)/.test(m.text || "")))
);

export type AskFlowMsg = { role: string; name?: string; text?: string; ts?: string; askUser?: { answer?: unknown; questions?: readonly unknown[] } };

/** 某条 user 消息是否在产生任何进展前就被直接拒绝/报错（例如 agy pending question 拒收图片、撞锁、限流）：
 *  这类失败的 user 轮次并未被 agent 消费，不应把前面的提问卡误标为「已回答」。 */
function isRejectedUserTurn(msgs: readonly AskFlowMsg[], userIndex: number): boolean {
  let hasProgress = false;
  let hasFailure = false;
  for (let k = userIndex + 1; k < msgs.length; k++) {
    const next = msgs[k]!;
    if (next.role === "user") break;
    if ((next.role === "assistant" && (next.text || "").trim()) || next.role === "thinking" || next.role === "tool") {
      hasProgress = true;
    } else if (isFailureSystemMsg(next)) {
      hasFailure = true;
    }
  }
  return !hasProgress && hasFailure;
}

/** 找出会话流中 askIndex 之后真正答复了该提问卡的消息（有效 user 消息或同轮后续 assistant/tool 进展）；
 *  会跳过未产生任何进展就报错的失败 user 轮次，避免提问卡被误锁为已答。 */
export function findSessionAskResolution(
  msgs: readonly AskFlowMsg[],
  askIndex: number,
): { kind: "user" | "progress"; msg: AskFlowMsg } | null {
  for (let j = askIndex + 1; j < msgs.length; j++) {
    const m = msgs[j]!;
    if (m.role !== "user") continue;
    if (isRejectedUserTurn(msgs, j)) continue;
    return { kind: "user", msg: m };
  }
  for (let j = askIndex + 1; j < msgs.length; j++) {
    const m = msgs[j]!;
    if (m.role === "assistant" && (m.text || "").trim()) return { kind: "progress", msg: m };
    if (m.role === "tool" && m.name !== "AskUserQuestion" && m.name !== "ask_question" && m.name !== "image") {
      return { kind: "progress", msg: m };
    }
  }
  return null;
}

/** 会话里最后一张结构化提问卡是否仍处于未作答态（跳过未产生进展的失败 user 轮次）。 */
export function hasUnansweredSessionAsk(msgs: readonly AskFlowMsg[] | null | undefined): boolean {
  if (!msgs?.length) return false;
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i]!;
    if (m.role === "tool" && (m.name === "AskUserQuestion" || m.name === "ask_question") && m.askUser?.questions?.length) {
      if (m.askUser.answer) return false;
      return !findSessionAskResolution(msgs, i);
    }
  }
  return false;
}

/** 两条不变量（有测试盯着）：每个下标恰好出现一次；每段的 main、process 各自保持原顺序 */
export function splitConversation(msgs: Msg[] | null | undefined, running = false, paused = false): Segment[] {
  const list = msgs || [];
  const isUser = (m: Msg) => m.role === "user";
  const isBgDone = (m: Msg) => /后台任务 \S+ → (completed|success|succeeded|done)(?![\w-])/.test(m.text || "");
  // legacy 会话的失败不带 name，只能认文本；带了 name 的（decision / changes / permission…）按 name 走，不猜
  const isFailure = (m: Msg) => m.role === "system" && (m.name === "error"
    || (!m.name && (/^(⚠️|⛔|⌛)/.test(m.text || "") || /本轮失败|进程退出 \(code -?\d+\)/.test(m.text || ""))));
  const isDivider = (m: Msg) => m.role === "system" && (m.name === "handoff" || m.name === "fork" || m.name === "compact");
  // 后台任务通知（name=background；旧投影是 ⚠️ + name=error）不是失败，但仍是分界：汇报前 agent 那句「已在后台跑」算这一段的输出；
  // 结构化提问（AskUserQuestion）同样是面向用户的内容而非后台过程工具：提问前输出的方案正文必须留在主对话
  const isBg = (m: Msg) => m.role === "system" && m.name === "background";
  const isReceipt = (m: Msg) => m.role === "system" && m.name === "delivery-receipt";
  const isAskTool = (m: Msg) => m.role === "tool" && (m.name === "AskUserQuestion" || m.name === "ask_question");
  const isBoundary = (m: Msg) => isUser(m) || isFailure(m) || isBg(m) || isReceipt(m) || isAskTool(m);
  const segs: Building[] = [];
  let cur: Building | null = null;
  for (let i = 0; i < list.length; i++) {
    const m = list[i];
    // 新段：遇到 user，且当前段已经有人回过话；段首之前的系统消息不算「回过话」
    if (!cur || (isUser(m) && cur.userSeen && cur.replied)) {
      cur = { start: i, main: [], process: [], tools: 0, toolCalls: 0, hasCallIds: false, thinking: 0, errors: 0, systemErrors: 0, toolErrors: 0, running: false, userSeen: false, replied: false, held: [], seenCallIds: new Set(), seenErrCallIds: new Set() };
      segs.push(cur);
    }
    if (isUser(m)) { cur.userSeen = true; cur.main.push(i); continue; }
    if (cur.userSeen) cur.replied = true;
    if (m.role === "system") {
      if (isFailure(m) && !isBgDone(m)) { cur.main.push(i); cur.systemErrors++; cur.errors++; }
      else if (m.name === "warning" || isDivider(m) || m.name === "role-report" || m.name === "role-dirty" || isReceipt(m)) cur.main.push(i);
      else cur.process.push(i);
      continue;
    }
    if (m.role === "tool") {
      if (m.name === "image" || isAskTool(m)) { cur.main.push(i); continue; }
      cur.tools++;
      const cid = (m.callId || "").trim();
      if (cid) {
        cur.hasCallIds = true;
        if (!cur.seenCallIds.has(cid)) { cur.seenCallIds.add(cid); cur.toolCalls++; }
      } else {
        cur.toolCalls++;
      }
      if (isToolError(m)) {
        if (cid) {
          if (!cur.seenErrCallIds.has(cid)) { cur.seenErrCallIds.add(cid); cur.toolErrors++; cur.errors++; }
        } else {
          cur.toolErrors++; cur.errors++;
        }
      }
      cur.process.push(i);
      continue;
    }
    if (m.role === "thinking") { cur.thinking++; cur.process.push(i); continue; }
    if (m.role === "assistant") {
      let continued = false;
      for (let j = i + 1; j < list.length && !isBoundary(list[j]); j++) if (list[j].role === "tool") { continued = true; break; }
      if (continued) cur.process.push(i);
      else { cur.main.push(i); cur.held!.push(i); }
      continue;
    }
    cur.process.push(i);   // 不认识的角色：宁可进抽屉也不丢
  }
  const last = segs[segs.length - 1];
  if (last && running) {
    last.running = true;
    // 还在跑、也没停下来等人的段：主对话里先撤下「看起来像结论」的回复，原位并回过程（保持原顺序）
    if (!paused && last.held!.length) {
      const held = new Set(last.held);
      last.main = last.main.filter((i) => !held.has(i));
      last.process = [...last.process, ...held].sort((a, b) => a - b);
    }
  }
  return segs.map(({ start, main, process, tools, toolCalls, hasCallIds, thinking, errors, systemErrors, toolErrors, running: r }) => ({
    start, main, process, tools, toolCalls, hasCallIds, thinking, errors, systemErrors, toolErrors, running: r,
  }));
}

export type SegmentEditsResult = { paths: string[]; proven: boolean };

/**
 * 这一段改过的文件（去重，按第一次出现的顺序）：
 * 1) 优先收集服务端由真实工具结果证实的 `editedPaths`（AGY apply_edits 含部分成功、Edit/Write 成功回包、Codex file_change）以及 Codex「✎ 文件」；
 * 2) 仅对没有对应失败结果且没有 `editedPaths` 的老格式 `Edit/Write/MultiEdit/NotebookEdit` 调用行兜底；此时 proven=false（仅记录到调用路径，不能断言为最终改动文件数）。
 */
export function segmentEditsDetail(msgs: Msg[] | null | undefined, seg: Pick<Segment, "process"> | null | undefined): SegmentEditsResult {
  const out: string[] = [], seen = new Set<string>();
  let anyProven = false, anyInferred = false;
  const failedCallIds = new Set<string>();
  const provenCallIds = new Set<string>();
  const list = msgs || [];
  for (const i of seg?.process || []) {
    const m = list[i];
    if (!m || m.role !== "tool") continue;
    const cid = (m.callId || "").trim();
    if (cid && isToolError(m) && m.outcome !== "partial") failedCallIds.add(cid);
    if (cid && Array.isArray(m.editedPaths) && m.editedPaths.length) provenCallIds.add(cid);
  }
  const add = (p: unknown, isProven: boolean) => {
    const s = String(p || "").trim();
    if (!s || s.startsWith("{") || seen.has(s)) return;
    seen.add(s);
    out.push(s);
    if (isProven) anyProven = true;
    else anyInferred = true;
  };
  for (const i of seg?.process || []) {
    const m = list[i];
    if (!m || m.role !== "tool") continue;
    if (Array.isArray(m.editedPaths) && m.editedPaths.length) {
      for (const p of m.editedPaths) add(p, true);
      continue;
    }
    if (isToolError(m)) continue;
    const cid = (m.callId || "").trim();
    if (cid && (failedCallIds.has(cid) || provenCallIds.has(cid))) continue;
    if (/^(Edit|Write|MultiEdit|NotebookEdit)$/.test(m.name || "")) add((m.text || "").split("\n")[0], false);
    else if (m.name === "✎ 文件") {
      for (const line of (m.text || "").split("\n")) add(line.replace(/^\s*(add|added|create|created|update|updated|modify|modified|delete|deleted|remove|removed|rename|renamed)\s+/i, ""), true);
    }
  }
  return { paths: out, proven: out.length > 0 && anyProven && !anyInferred };
}

export function segmentEdits(msgs: Msg[] | null | undefined, seg: Pick<Segment, "process"> | null | undefined): string[] {
  return segmentEditsDetail(msgs, seg).paths;
}

export type Verification = { label: string; scope: string; ok: boolean | null };
/** 这一段跑过的验证：按实际跑的那一段（scope）只留最后一次结论。结论只来自服务端投影的 verify 字段，不看输出文本（规则 9） */
export function segmentVerifications(msgs: Msg[] | null | undefined, seg: Pick<Segment, "process"> | null | undefined): Verification[] {
  const byScope = new Map<string, Verification>();
  for (const i of seg?.process || []) {
    const v = (msgs || [])[i]?.verify;
    if (!v || typeof v.label !== "string") continue;
    const scope = typeof v.scope === "string" && v.scope ? v.scope : v.label;
    byScope.delete(scope);   // 重跑的挪到最后，顺序跟着最近一次走
    byScope.set(scope, { label: v.label, scope, ok: v.ok === true ? true : v.ok === false ? false : null });
  }
  return [...byScope.values()];
}

/** 判断一条消息是否为交付/拍板回执卡（纯展示投影，不计入轮次用时，尾随回执排在过程入口之后）。 */
export const isDeliveryReceiptMsg = (m: Pick<Msg, "role" | "name"> | null | undefined): boolean =>
  m?.role === "system" && m?.name === "delivery-receipt";

/** 将一段主消息拆成「过程入口之前」与「过程入口之后的尾随交付回执」，避免用户事后点请求坞把过程入口挤到回执卡下面。 */
export function splitMainForProc(main: readonly number[], msgs: readonly Msg[]): { beforeProc: number[]; afterProc: number[] } {
  let cut = main.length - 1;
  while (cut >= 0 && isDeliveryReceiptMsg(msgs[main[cut]!])) cut--;
  return { beforeProc: main.slice(0, cut + 1), afterProc: main.slice(cut + 1) };
}

const isIgnoredInDuration = (m: Pick<Msg, "role" | "name"> | null | undefined): boolean =>
  (m?.role === "system" && m?.name === "compact") || isDeliveryReceiptMsg(m);

/** 一段的用时（段首到段尾最后一条非压缩提示/非交付回执消息的时间差）；不到 1 秒或时间戳缺失 = 0 */
export function segmentDurationMs(seg: Segment, msgs: Msg[]): number {
  const all = [...seg.main, ...seg.process].filter((i) => !isIgnoredInDuration(msgs[i]));
  if (!all.length) return 0;
  const startIdx = isIgnoredInDuration(msgs[seg.start]) ? Math.min(...all) : seg.start;
  const a = Date.parse(msgs[startIdx]?.ts || ""), b = Date.parse(msgs[Math.max(...all)]?.ts || "");
  const ms = Number.isFinite(a) && Number.isFinite(b) ? b - a : 0;
  return ms >= 1000 ? ms : 0;
}

const TURN_END_SLACK_MS = 5_000;

/** 把第 k 段对准对应的 Runner turnEnd（按时间窗 [本段起点 - 5s, 下一段起点) 取最后一条）；运行中的段恒为 null */
export function matchSegmentTurnEnd(
  msgs: readonly Msg[],
  segs: readonly Pick<Segment, "start" | "main" | "process" | "running">[],
  k: number,
  turnEnds: readonly TurnEnd[] | null | undefined,
): TurnEnd | null {
  if (!turnEnds?.length || k < 0 || k >= segs.length || segs[k]!.running) return null;
  const segTs = (idx: number) => {
    const s = segs[idx]!;
    const ui = s.main.find((i) => msgs[i]?.role === "user");
    const raw = ui !== undefined ? msgs[ui]?.ts : msgs[s.start]?.ts;
    const ms = Date.parse(raw || "");
    return Number.isFinite(ms) ? ms : null;
  };
  const from = segTs(k);
  if (from === null) {
    if (k === segs.length - 1 && turnEnds.length === segs.length) return turnEnds[turnEnds.length - 1]!;
    return null;
  }
  let to = Infinity;
  for (let j = k + 1; j < segs.length; j++) {
    const next = segTs(j);
    if (next !== null) { to = next; break; }
  }
  let hit: TurnEnd | null = null;
  for (const te of turnEnds) {
    const at = Date.parse(te.at || "");
    if (!Number.isFinite(at) || at < from - TURN_END_SLACK_MS || at >= to) continue;
    hit = te;
  }
  return hit;
}

export type TurnAlert = { tone: "bad" | "warn" | "muted"; kind: "failed" | "unknown" | "interrupted" | "verify_failed"; label: string };

/** 一轮是否需要顶栏 / 卡片级显式状态提醒（三端共享表，规则 9 / 12）：
 *  普通过程工具试错不触发顶栏红警；仅真实轮次失败、结果待核实、中断或最终结构化 verify 未通过才返回明确状态。 */
export function segmentAlert(input: {
  seg: Pick<Segment, "running" | "systemErrors" | "process">;
  msgs: Msg[];
  turnEnd?: TurnEnd | null;
  taskFailed?: boolean;
}): TurnAlert | null {
  const { seg, msgs, turnEnd, taskFailed } = input;
  if (seg.running) return null;
  if (turnEnd?.type === "unknown-outcome") return { tone: "warn", kind: "unknown", label: "结果待核实" };
  if (turnEnd?.type === "failed" || seg.systemErrors > 0 || taskFailed) return { tone: "bad", kind: "failed", label: "本轮失败" };
  if (turnEnd?.type === "interrupted") return { tone: "muted", kind: "interrupted", label: "已中断" };
  const vs = segmentVerifications(msgs, seg);
  if (vs.some((v) => v.ok === false)) return { tone: "bad", kind: "verify_failed", label: "验证未通过" };
  return null;
}

export type VerifySummary = { text: string; tone: "ok" | "bad" | "none" };
type TrFn = (k: string, ...a: Array<string | number>) => string;
const fillTr: TrFn = (k, ...a) => k.replace(/\{(\d+)\}/g, (m, i) => (a[Number(i)] !== undefined ? String(a[Number(i)]) : m));

/** 过程入口行旁边的结构化验证摘要（按 scope 取最后一次结论）：有证据才写，绝不从输出猜 */
export function formatVerifySummary(vs: readonly Verification[], tr: TrFn = fillTr): VerifySummary | null {
  if (!vs.length) return null;
  const failed = vs.filter((v) => v.ok === false);
  const passed = vs.filter((v) => v.ok === true);
  const unknown = vs.filter((v) => v.ok === null);
  if (failed.length) {
    if (passed.length) return { text: tr("✗ {0} 项失败 · {1} 项通过", failed.length, passed.length), tone: "bad" };
    return { text: failed.length === 1 ? `✗ ${failed[0]!.label}` : tr("✗ {0} 项验证失败", failed.length), tone: "bad" };
  }
  if (passed.length && !unknown.length) {
    return { text: passed.length === 1 ? `✓ ${passed[0]!.label}` : tr("✓ {0} 项验证通过", passed.length), tone: "ok" };
  }
  if (passed.length && unknown.length) {
    return { text: tr("✓ {0} 项通过 · ? {1} 项未明", passed.length, unknown.length), tone: "none" };
  }
  return { text: unknown.length === 1 ? `? ${unknown[0]!.label}` : tr("? {0} 项验证未明", unknown.length), tone: "none" };
}

/** 过程入口的读数：思考几次、调用次数/记录数、改了几个文件、用时、出错几处与验证结论。出错数必须带着走（规则 12） */
export type SegmentSummary = {
  thinking: number;
  tools: number;
  toolCalls: number;
  hasCallIds: boolean;
  edits: number;
  editsProven: boolean;
  durationMs: number;
  errors: number;
  systemErrors: number;
  toolErrors: number;
  processCount: number;
  verifications: Verification[];
};
export function segmentSummary(seg: Segment, msgs: Msg[]): SegmentSummary {
  const ed = segmentEditsDetail(msgs, seg);
  return {
    thinking: seg.thinking,
    tools: seg.tools,
    toolCalls: seg.toolCalls,
    hasCallIds: seg.hasCallIds,
    edits: ed.paths.length,
    editsProven: ed.proven,
    durationMs: segmentDurationMs(seg, msgs),
    errors: seg.errors,
    systemErrors: seg.systemErrors,
    toolErrors: seg.toolErrors,
    processCount: seg.process.length,
    verifications: segmentVerifications(msgs, seg),
  };
}

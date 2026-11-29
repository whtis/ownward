// 一件事的对话怎么切：会话消息（可能只是尾部 tail 条）→ 这件事的那一段 → splitConversation 的段。纯逻辑，有单测。
// 线程卡（kind thread）只看那一问：消息按全量下标落在 [fromOrd, toOrd) 里的才算（服务端 work-items.ts 切线程用的是同一个 ord）；
// 更早的线程已经有结论了，不跟着会话此刻的「在跑 / 待批准」走。
import type { Msg } from "./fold.ts";
import { splitConversation, type Segment } from "./split.ts";

export type ConvInput = {
  messages: Msg[]; omitted?: number; turn?: string; pendingCount?: number;
  thread?: { fromOrd: number; toOrd?: number } | null;
};
export type ConvModel = {
  msgs: Msg[];
  /** msgs[0] 在全量会话里的下标：段的绝对 key = base + seg.start（窗口滑动、翻页都不变） */
  base: number;
  segs: Segment[];
  running: boolean;
  paused: boolean;
  bgWaiting: boolean;
  /** 这件事还在不在跟着会话此刻的状态走（更早的线程不跟） */
  live: boolean;
  /** 线程的开头被 tail 切掉了：要多要一页才完整 */
  truncated: boolean;
};

/** 这一轮停下来等后台任务汇报（runner 发的 ⏳ background_waiting 是最后一条）：agent 刚说的话该留在主对话 */
export function bgWaiting(messages: Msg[], turn?: string): boolean {
  const last = messages[messages.length - 1];
  return turn === "running" && last?.role === "system" && /^⏳/.test(last.text || "") && /后台/.test(last.text || "");
}

export function conversationModel(input: ConvInput): ConvModel {
  const all = input.messages || [], off = input.omitted || 0;
  let msgs = all, base = off, live = true, truncated = false;
  const th = input.thread;
  if (th) {
    const from = Math.max(th.fromOrd, off), to = th.toOrd === undefined ? off + all.length : Math.min(th.toOrd, off + all.length);
    msgs = all.slice(Math.max(0, from - off), Math.max(0, to - off));
    base = from;
    live = th.toOrd === undefined;
    truncated = th.fromOrd < off;
  }
  const running = live && input.turn === "running";
  const bg = running && bgWaiting(msgs, input.turn);
  const paused = running && ((input.pendingCount || 0) > 0 || bg);
  return { msgs, base, segs: splitConversation(msgs, running, paused), running, paused, bgWaiting: bg, live, truncated };
}

/** 过程看的是哪一轮：地址里的 turn（段首绝对下标）对得上就是它；没给 / 已滑出窗口 → 最新一轮 */
export function pickSegment(m: Pick<ConvModel, "segs" | "base">, turn: number | null | undefined): number {
  if (turn !== null && turn !== undefined) {
    const k = m.segs.findIndex((s) => s.start + m.base === turn);
    if (k >= 0) return k;
  }
  return m.segs.length - 1;
}

/** 标题栏 / 抽屉页签上的出错数：只算最近一段。整个会话累计的数字只会让人对红点脱敏；每段自己的在那一段的入口上 */
export const latestErrors = (m: Pick<ConvModel, "segs">) => m.segs[m.segs.length - 1]?.errors || 0;

// 旁观外部 CC / Codex 会话的增量读（旧 web/tasks.js fetchCcInc / pollCcObserve）：/api/cc/session?id=&after=<offset>，
// 首帧、记录换文件（revision 变了）或截断重建时，清空累积再合并。
import type { CcRead } from "../types.ts";

export type CcAcc = { msgs: CcRead["messages"]; offset: number; truncated: boolean; before?: number; revision?: string };
export const CC_EMPTY: CcAcc = { msgs: [], offset: 0, truncated: false };

/** sent = 这次请求带的 after；返回新的累积和「有没有长」 */
export function mergeCc(acc: CcAcc, sent: number, r: CcRead): { acc: CcAcc; grew: boolean } {
  const reset = sent === 0 || r.offset < sent || r.revision !== acc.revision;
  const msgs = [...(reset ? [] : acc.msgs), ...(r.messages || [])];
  const before = reset ? r.before : acc.before;
  return {
    acc: { msgs, offset: r.offset, truncated: reset ? !!r.truncated : acc.truncated || !!r.truncated, ...(before ? { before } : {}), ...(r.revision ? { revision: r.revision } : {}) },
    grew: (r.messages || []).length > 0 || reset,
  };
}

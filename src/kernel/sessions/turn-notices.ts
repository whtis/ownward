// 直发和排队消息都由 TurnSubmission 在新命令提交前领取决定。
// 只确认本次取出的记录；确定没送出时原样退回，结果未知时保留原消费身份。
import { readRunJournalStrictIndexed, reduceRuns } from "../../runs/repository.ts";
import { splitDecisions, wrapDecisions } from "../approval/notice-envelope.ts";
import { noticeService, type Notice, type NoticeConsumer, type NoticeTarget } from "../approval/notices.ts";
import { log } from "../../util.ts";

/** 已消费却没有任何下文（Runner 里查不到这个 command 的 run）超过这么久，当作没送到退回——崩在「记了消费、还没发」之间的那种 */
const LOST_AFTER_MS = 10 * 60_000;
/** 只回看这么久以内消费的：更早的早就有结论，不必每轮翻 runs.jsonl */
const RECLAIM_WINDOW_MS = 24 * 3600_000;

export interface TurnNotices { text: string; notices: Notice[]; release(why?: string): void }

/** 斜杠命令必须独占整条消息（CC 只在整条就是命令时才解释它）：这种轮次不带，留给下一条正常的话 */
export const isSlashCommand = (text: string) => /^\/\S/.test(text.trim());

/** 发之前调：取出未消费的决定、记到 by 名下，拼在 text 最前面。没有可带的（或是斜杠命令）返回 null。
 *  调用方发送被确定拒绝时必须调 release()；结果未知不要调（按同一 identity 重试会原样再带一次）。 */
export function takeTurnNotices(dataRoot: string, target: NoticeTarget, text: string, by: NoticeConsumer, now = Date.now()): TurnNotices | null {
  if (isSlashCommand(text)) return null;
  const svc = noticeService(dataRoot);
  const consumer = { ...by };
  const notices = svc.takeFor(target, consumer, by.commandId ? (claimed) => {
    try { return lostNoticeIds(dataRoot, claimed, now); }
    catch (e) {
      log(`notices reclaim: ${e instanceof Error ? e.message : e}`);
      return new Set<string>();
    }
  } : undefined);
  if (!notices.length) return null;
  // 输入已经带着一层决定信封：并进那一层，不再叠第二层（评审第 15 条）
  const inner = splitDecisions(text), ids = notices.map(n => n.id);
  return {
    text: inner ? wrapDecisions([...inner.lines, ...notices.map((n) => n.text)], inner.rest) : wrapDecisions(notices.map((n) => n.text), text),
    notices,
    release(why) { svc.release(ids, consumer, why); },
  };
}

/** 消费它的那轮被证明没送到：run 到了终态却从没开始（Provider 忙 / 拒收 / 中断 / 结果未知），或 runs.jsonl 里压根没有、且已过 LOST_AFTER_MS。
 *  只看 RECLAIM_WINDOW_MS 以内消费的——窗口外的早有结论，查不到 run 也不退（以前窗口只挡「要不要翻 runs」，判丢的谓词不看它）。
 *  runs 走增量索引、只留可疑 command 的事件，普通轮次不再每次全量解析 runs.jsonl */
function lostNoticeIds(dataRoot: string, claimed: readonly Notice[], now: number): Set<string> {
  const lost = new Set<string>();
  const inWindow = (n: Notice) => now - (Date.parse(n.consumedAt ?? "") || 0) < RECLAIM_WINDOW_MS;
  const suspects = claimed.filter((n) => n.consumedBy?.commandId && inWindow(n));
  if (!suspects.length) return lost;
  const ids = new Set(suspects.map((n) => n.consumedBy!.commandId!));
  const runs = new Map(reduceRuns(readRunJournalStrictIndexed(dataRoot, undefined, (e) => ids.has(e.commandId))).map((r) => [r.commandId, r]));
  for (const n of suspects) {
    // 只判绑在 Runner command 上的：流水线（mutationId）/ Codex 评审的消费由它们自己按 identity 重发、按失败退回，
    // 这里拿 commandId 去 runs.jsonl 查必然查不到，会把正在跑的那一段的决定误判成丢了、转手塞给别的轮次
    const r = runs.get(n.consumedBy!.commandId!);
    if (r ? r.terminal && !r.startedAt : now - Date.parse(n.consumedAt!) > LOST_AFTER_MS) lost.add(n.id);
  }
  return lost;
}

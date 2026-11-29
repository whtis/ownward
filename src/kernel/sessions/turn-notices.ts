// 发送入口共用的「带上用户的决定」：/api/dev/send、角色主会话 continue_task、主助手追加、PR 评论转发、
// 忙时队列 flush 都汇到 KernelSessionService.submitTurn，流水线每段在 advancePipeline 里先取（它的 identity 是 mutationId，
// 而且 Codex 评审不经会话）。四处只调这一个函数，拼法、跳过斜杠命令、消费绑定只有一份。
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
  try { if (by.commandId) reclaimLost(dataRoot, target, now); } catch (e) { log(`notices reclaim: ${e instanceof Error ? e.message : e}`); }
  const notices = svc.takeFor(target, by);
  if (!notices.length) return null;
  // 输入已经带着一层决定信封（流水线段在 advancePipeline 里先包过）：并进那一层，不再叠第二层（评审第 15 条）
  const inner = splitDecisions(text);
  return {
    text: inner ? wrapDecisions([...inner.lines, ...notices.map((n) => n.text)], inner.rest) : wrapDecisions(notices.map((n) => n.text), text),
    notices,
    release(why) { svc.release(notices.map((n) => n.id), by, why); },
  };
}

/** 消费它的那轮被证明没送到：run 到了终态却从没开始（Provider 忙 / 拒收 / 中断 / 结果未知），或 runs.jsonl 里压根没有、且已过 LOST_AFTER_MS。
 *  只看 RECLAIM_WINDOW_MS 以内消费的——窗口外的早有结论，查不到 run 也不退（以前窗口只挡「要不要翻 runs」，判丢的谓词不看它）。
 *  runs 走增量索引、只留可疑 command 的事件，普通轮次不再每次全量解析 runs.jsonl */
function reclaimLost(dataRoot: string, target: NoticeTarget, now: number): void {
  const svc = noticeService(dataRoot);
  const inWindow = (n: Notice) => now - (Date.parse(n.consumedAt ?? "") || 0) < RECLAIM_WINDOW_MS;
  const suspects = svc.list({ consumed: true }).filter((n) => n.consumedBy?.commandId && inWindow(n));
  if (!suspects.length) return;
  const ids = new Set(suspects.map((n) => n.consumedBy!.commandId!));
  const runs = new Map(reduceRuns(readRunJournalStrictIndexed(dataRoot, undefined, (e) => ids.has(e.commandId))).map((r) => [r.commandId, r]));
  svc.reclaim(target, (n) => {
    // 只判绑在 Runner command 上的：流水线（mutationId）/ Codex 评审的消费由它们自己按 identity 重发、按失败退回，
    // 这里拿 commandId 去 runs.jsonl 查必然查不到，会把正在跑的那一段的决定误判成丢了、转手塞给别的轮次
    const commandId = n.consumedBy?.commandId;
    if (!commandId || !inWindow(n)) return false;
    const r = runs.get(commandId);
    if (!r) return now - (Date.parse(n.consumedAt ?? "") || 0) > LOST_AFTER_MS;
    return !!r.terminal && !r.startedAt;
  });
}

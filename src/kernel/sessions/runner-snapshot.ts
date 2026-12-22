// Runner 日志的一致只读快照，供会话投影和索引共享。
import { statSync } from "fs";
import { join } from "path";
import { grewInPlace, RunnerCommandJournal, RunnerEventJournal, type RunnerCommandRecord, type RunnerEventRecord } from "../../runner/journals.ts";

function runnerJournalSignature(dataRoot:string):string{return["events.jsonl","commands.jsonl"].map(name=>{try{const st=statSync(join(dataRoot,"runner",name));return`${st.size}:${st.mtimeMs}`;}catch{return"0:0";}}).join("|");}
export type RunnerSnapshot={journal:RunnerEventJournal;events:RunnerEventRecord[];commands:Map<string,RunnerCommandRecord>;commandsBySession?:Map<string,RunnerCommandRecord[]>;approvalsBySession?:Map<string,{requestId:string;at:string}[]>;signature:string;bySession:Map<string,RunnerEventRecord[]>};
function bucketBySession(events:readonly RunnerEventRecord[]):{bySession:Map<string,RunnerEventRecord[]>;approvalsBySession:Map<string,{requestId:string;at:string}[]>}{const bySession=new Map<string,RunnerEventRecord[]>(),approvalsBySession=new Map<string,{requestId:string;at:string}[]>();for(const event of events){const list=bySession.get(event.sessionId);if(list)list.push(event);else bySession.set(event.sessionId,[event]);if(event.type==="approval-requested"&&typeof event.approvalRequestId==="string"){const reqs=approvalsBySession.get(event.sessionId);const item={requestId:event.approvalRequestId,at:String(event.at??"")};if(reqs)reqs.push(item);else approvalsBySession.set(event.sessionId,[item]);}}return{bySession,approvalsBySession};}
function bucketCommandsBySession(commands:Iterable<RunnerCommandRecord>):Map<string,RunnerCommandRecord[]>{const map=new Map<string,RunnerCommandRecord[]>();for(const command of commands){const list=map.get(command.sessionId);if(list)list.push(command);else map.set(command.sessionId,[command]);}return map;}
type CachedStableSnapshot = {
  fileSig: string;
  eventsToken: string;
  commandsToken: string;
  eventCount: number;
  commandCount: number;
  lastEventId: string;
  lastCommandId: string;
  snapshot: RunnerSnapshot;
};
const stableSnapshotCache = new Map<string, CachedStableSnapshot>();
export function clearStableRunnerSnapshotCache(dataRoot?: string): void {
  if (dataRoot === undefined) stableSnapshotCache.clear();
  else stableSnapshotCache.delete(dataRoot);
}
function extendSessionBuckets(
  prev: RunnerSnapshot,
  events: readonly RunnerEventRecord[],
  fromIndex: number,
): { bySession: Map<string, RunnerEventRecord[]>; approvalsBySession: Map<string, { requestId: string; at: string }[]> } {
  if (fromIndex >= events.length) {
    return { bySession: prev.bySession, approvalsBySession: prev.approvalsBySession ?? new Map() };
  }
  // Copy-on-write 增量分桶：只对本次有新事件的 1~2 个 session 浅拷贝小数组，其余数百个未变 session 复用原数组引用，
  // 绝不重扫全量历史事件，避免高内存压力下触发大面积换页。
  const bySession = new Map(prev.bySession);
  const approvalsBySession = new Map(prev.approvalsBySession ?? []);
  const touchedSessions = new Set<string>(), touchedApprovals = new Set<string>();
  for (let i = fromIndex; i < events.length; i++) {
    const event = events[i]!;
    let list = bySession.get(event.sessionId);
    if (!touchedSessions.has(event.sessionId)) {
      list = list ? [...list] : [];
      bySession.set(event.sessionId, list);
      touchedSessions.add(event.sessionId);
    }
    list!.push(event);
    if (event.type === "approval-requested" && typeof event.approvalRequestId === "string") {
      let reqs = approvalsBySession.get(event.sessionId);
      if (!touchedApprovals.has(event.sessionId)) {
        reqs = reqs ? [...reqs] : [];
        approvalsBySession.set(event.sessionId, reqs);
        touchedApprovals.add(event.sessionId);
      }
      reqs!.push({ requestId: event.approvalRequestId, at: String(event.at ?? "") });
    }
  }
  return { bySession, approvalsBySession };
}
function extendCommandBuckets(
  prev: RunnerSnapshot,
  cmdList: readonly RunnerCommandRecord[],
  fromIndex: number,
): { commands: Map<string, RunnerCommandRecord>; commandsBySession: Map<string, RunnerCommandRecord[]> } {
  if (fromIndex >= cmdList.length) {
    return { commands: prev.commands, commandsBySession: prev.commandsBySession ?? bucketCommandsBySession(prev.commands.values()) };
  }
  const commands = new Map(prev.commands);
  const commandsBySession = new Map(prev.commandsBySession ?? bucketCommandsBySession(prev.commands.values()));
  const touched = new Set<string>();
  for (let i = fromIndex; i < cmdList.length; i++) {
    const command = cmdList[i]!;
    commands.set(command.commandId, command);
    let list = commandsBySession.get(command.sessionId);
    if (!touched.has(command.sessionId)) {
      list = list ? [...list] : [];
      commandsBySession.set(command.sessionId, list);
      touched.add(command.sessionId);
    }
    list!.push(command);
  }
  return { commands, commandsBySession };
}
/** 一次读稳整个 runner journal（读前后指纹一致才算稳），顺手按会话分桶——批量投影/索引扫描每个会话时不必各自重扫全部事件与命令。
 *  events.jsonl / commands.jsonl 文件指纹未变时直接复用上次稳定快照；同 inode 只追加时按增量尾事件原地续算分桶，
 *  避免每次追加 1 条事件就遍历数万条冻结对象。 */
export function readStableRunnerSnapshot(dataRoot:string,afterRead?:()=>void):RunnerSnapshot{
  const cached = !afterRead ? stableSnapshotCache.get(dataRoot) : undefined;
  if (cached) {
    const sig = runnerJournalSignature(dataRoot);
    if (cached.fileSig === sig) return cached.snapshot;
  }
  let last: RunnerSnapshot | undefined;
  for (let attempt = 0; attempt < 3; attempt++) {
    const before = runnerJournalSignature(dataRoot);
    const journal = new RunnerEventJournal(dataRoot);
    const commandJournal = new RunnerCommandJournal(dataRoot);
    const events = journal.readStrict();
    const cmdList = commandJournal.readStrict();
    const eventsToken = journal.cacheToken();
    const commandsToken = commandJournal.cacheToken();
    afterRead?.();
    const after = runnerJournalSignature(dataRoot);
    const canExtendEvents = !!cached
      && grewInPlace(cached.eventsToken, eventsToken)
      && events.length >= cached.eventCount
      && (cached.eventCount === 0 || events[cached.eventCount - 1]?.eventId === cached.lastEventId);
    const canExtendCommands = !!cached
      && grewInPlace(cached.commandsToken, commandsToken)
      && cmdList.length >= cached.commandCount
      && (cached.commandCount === 0 || cmdList[cached.commandCount - 1]?.commandId === cached.lastCommandId);
    const { bySession, approvalsBySession } = canExtendEvents
      ? extendSessionBuckets(cached.snapshot, events, cached.eventCount)
      : bucketBySession(events);
    const { commands, commandsBySession } = canExtendCommands
      ? extendCommandBuckets(cached.snapshot, cmdList, cached.commandCount)
      : (() => {
        const map = new Map(cmdList.map((command) => [command.commandId, command]));
        return { commands: map, commandsBySession: bucketCommandsBySession(map.values()) };
      })();
    last = {
      journal,
      events,
      commands,
      commandsBySession,
      approvalsBySession,
      signature: `${after}|seq:${events.at(-1)?.sequence ?? 0}|events:${events.length}|commands:${commands.size}`,
      bySession,
    };
    if (before === after) {
      if (!afterRead) {
        stableSnapshotCache.set(dataRoot, {
          fileSig: after,
          eventsToken,
          commandsToken,
          eventCount: events.length,
          commandCount: cmdList.length,
          lastEventId: events.at(-1)?.eventId ?? "",
          lastCommandId: cmdList.at(-1)?.commandId ?? "",
          snapshot: last,
        });
      }
      return last;
    }
  }
  return { ...last!, signature: `unstable:${crypto.randomUUID()}:${last!.signature}` };
}

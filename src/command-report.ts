// 一条命令有结论了吗：按命令的终态判，不按消息时间戳猜。角色主会话的台账和主助手的带回共用这一份，
// 两边各判一套迟早漂移成两种说法。
//
// 为什么不看消息：被打断的回合不产生任何消息，中途的话会被当成结论；人接着聊时也分不清哪句属于哪一轮。
// 投影后的消息不带 commandId，所以窗口按时间戳（command 接受 → terminal）。这要求命令独占一帧：
// 新任务的首轮 `dispatch:<任务 id>`，追加要带 clientMutationId + solo（input-queue.ts 的 solo）。
import { DATA, log } from "./util.ts";
import type { WorkTask } from "./dispatch.ts";

export type CommandOutcome = "done" | "failed" | "interrupted" | "unknown" | "cancelled";
export type CommandTerminal = "completed" | "failed" | "interrupted" | "unknown-outcome";
export interface TurnMsg { role: string; text?: string; name?: string; ts?: string; verify?: { label: string; scope?: string; ok: boolean | null; trust: string } }

export const REPORT_MAX_CHARS = 6000;
/** 正常结束、但窗口里没有一句结论（或最后一句之后还有工具调用）。Ownward 主会话派完任务没说话就收尾时，主对话用派发卡兜住，不报失败 */
export const NO_CONCLUSION = "这一轮结束了，但它没有给出结论，去任务里看看。";
/** 派发开始后还查不到任务 / 命令多久算丢了：放宽点，宁可晚报也不能把正在开的任务报成失败 */
export const LOST_AFTER_MS = 2 * 60_000;

// 和 web/src/conversation/split.ts 的 isFailure（原 V2 旧 web/feed.js）同一口径。后台任务通知现在投影成 name=background / warning，不会命中；
// 下面那条「后台任务 → completed」排除是给更早的 ⚠️ + name=error 投影兜底的
const isFailureMsg = (m: TurnMsg) => m.role === "system"
  && (m.name === "error" || (!m.name && /^(⚠️|⛔|⌛)|本轮失败|进程退出 \(code -?\d+\)/.test(m.text || "")))
  && !/后台任务 \S+ → (completed|success|succeeded|done)/.test(m.text || "");

/** 一条命令到终态后带回什么。窗口按时间戳：投影后的消息不带 commandId，这条命令是独占一帧，窗口里只有它的话 */
export function reportFromCommand(terminal: CommandTerminal, messages: readonly TurnMsg[], acceptedAt: string, terminalAt: string): { outcome: CommandOutcome; report: string; truncated?: boolean } {
  if (terminal === "interrupted") return { outcome: "interrupted", report: "这一轮被人停掉了，没有结论。" };
  if (terminal === "unknown-outcome") return { outcome: "unknown", report: "结果未知（Runner 没能确认这一轮怎么结束的），不会重发，去任务里看看。" };
  const from = Date.parse(acceptedAt) || 0, to = Date.parse(terminalAt) || Infinity;
  const seg = messages.filter((m) => { const at = Date.parse(m.ts || "") || 0; return at >= from && at <= to; });
  const failedWith = (m: TurnMsg | undefined) => ({ outcome: "failed" as const, report: `没办成：${(m?.text?.trim() || "这一轮失败了，没有留下原因，去任务里看看。").slice(0, 500)}` });
  if (terminal === "failed") return failedWith(seg.findLast(isFailureMsg));
  const lastAnswer = seg.findLastIndex((m) => m.role === "assistant" && (m.text || "").trim());
  // 最后一句之后又出错：人要知道它没办成，不能把中途的话当结论（规则 9）。出错之后它又说了话算恢复了
  const lastFailure = seg.findLastIndex(isFailureMsg);
  if (lastFailure > lastAnswer) return failedWith(seg[lastFailure]);
  const isProcessTool = (m: TurnMsg) => m.role === "tool" && m.name !== "image" && m.name !== "AskUserQuestion" && m.name !== "ask_question";
  const lastAskIndex = seg.findLastIndex((m) => m.role === "tool" && (m.name === "AskUserQuestion" || m.name === "ask_question") && (m.text || "").trim());
  if (lastAnswer < 0 && lastAskIndex >= 0 && lastAskIndex > lastFailure && !seg.slice(lastAskIndex + 1).some(isProcessTool)) {
    const askRaw = (seg[lastAskIndex].text || "").trim();
    return { outcome: "done", report: askRaw.slice(0, REPORT_MAX_CHARS), ...(askRaw.length > REPORT_MAX_CHARS ? { truncated: true } : {}) };
  }
  // 最后一句之后还有工具调用 = 那句是中途旁白，不是结论（比如 CLI 没说话就结束了）；截图与结构化提问卡不算后台工具步骤
  if (lastAnswer < 0 || seg.slice(lastAnswer + 1).some(isProcessTool)) return { outcome: "failed", report: NO_CONCLUSION };
  // 「值得记住的」是写给下一个接手的 agent 和收割的，不是给人的结论
  const raw = (seg[lastAnswer].text || "").trim(), body = raw.replace(/\n[#*\s]*值得记住的[\s\S]*$/, "").trim() || raw;
  return { outcome: "done", report: body.slice(0, REPORT_MAX_CHARS), ...(body.length > REPORT_MAX_CHARS ? { truncated: true } : {}) };
}

export interface CommandDeps {
  tasks: () => WorkTask[];
  session: (t: WorkTask) => { id: string } | null;
  command: (sessionId: string, mutationId: string) => { commandId: string; createdAt: string; disposition?: "rejected" | "unknown-outcome" } | null;
  terminal: (commandId: string) => { type: CommandTerminal; at: string } | null;
  queued: (sessionId: string, mutationId: string) => boolean;
  state: (t: WorkTask) => Promise<{ messages?: TurnMsg[] } | null>;
}
export async function taskSnapshot(t: Pick<WorkTask, "id" | "cwd" | "extraDirs">): Promise<any> {
  const { createSessionService } = await import("./session-service.ts");
  return createSessionService(t.id, [t.cwd, ...(t.extraDirs ?? [])]).state(t.id);
}
export async function realCommandDeps(root = DATA): Promise<CommandDeps> {
  const { loadTasks } = await import("./dispatch.ts");
  const { SessionRepository } = await import("./sessions/repository.ts");
  const { SessionRunnerBridgeStore, bridgeCommandDisposition } = await import("./kernel/sessions/bridge-store.ts");
  const { SessionInputQueueStore } = await import("./kernel/sessions/input-queue.ts");
  const { RunnerCommandJournal } = await import("./runner/journals.ts");
  const { runnerCommandRecord, runnerCommandEvents, isTurnCommand } = await import("./kernel/sessions/runner-consumer.ts");
  const repo = new SessionRepository(root), bridge = new SessionRunnerBridgeStore(root), queue = new SessionInputQueueStore(root);
  return {
    tasks: () => loadTasks(), session: (t) => repo.getByTaskId(t.id),
    command: (sessionId, mutationId) => {
      const c = bridge.list(sessionId).findLast((x) => x.clientMutationId === mutationId && isTurnCommand(x.kind));
      if (!c) return null;
      const record = runnerCommandRecord(root, c);
      const disposition = bridgeCommandDisposition(c);
      if (!record && disposition !== "rejected" && new RunnerCommandJournal(root).find(c.commandId)) {
        return { commandId: c.commandId, createdAt: c.createdAt, disposition: "unknown-outcome" };
      }
      return { commandId: c.commandId, createdAt: record?.acceptedAt ?? c.createdAt,
        ...(disposition && (disposition !== "rejected" || !record) ? { disposition } : {}) };
    },
    // state() can project new events, so read current journals after that call.
    terminal: (commandId) => {
      const record = new RunnerCommandJournal(root).find(commandId);
      const reservation = record && bridge.list(record.sessionId).find((entry) => entry.commandId === commandId);
      const event = record && (!reservation || runnerCommandRecord(root, reservation)) && runnerCommandEvents(root, record).find((x) => ["completed", "failed", "interrupted", "unknown-outcome"].includes(x.type));
      return event ? { type: event.type as CommandTerminal, at: event.at } : null;
    },
    queued: (sessionId, mutationId) => {
      const batch = queue.pendingBatch(sessionId);
      if (queue.list(sessionId).some((i) => i.clientMutationId === mutationId)) return true;
      if (!batch?.items.some((i) => i.clientMutationId === mutationId)) return false;
      const command = bridge.list(sessionId).find((c) => c.commandId === batch.commandId);
      // A rejected reservation is restored to the send queue. Until that write
      // finishes (including after a restart), it must not become a failure report.
      return !command || (bridgeCommandDisposition(command) === "rejected" && !runnerCommandRecord(root, command));
    },
    state: (t) => taskSnapshot(t),
  };
}

/** 流水线任务的「结论」是整条线的结论，不是第一段（判断）的：没走完就不报，走完 / 停下报一句 */
export function pipelineOutcome(t: WorkTask): { outcome: CommandOutcome; report: string } | null {
  const p = t.pipeline;
  if (!p || p.status === "running") return null;
  const last = [...p.runs].reverse().find((r) => r.summary);
  if (p.status === "answered") return { outcome: "done", report: last?.summary || "（判断段没有留下回答，去任务里看看）" };
  if (p.status === "done") return { outcome: "done", report: [p.note, p.prUrl ? `PR：${p.prUrl}` : ""].filter(Boolean).join("\n") };
  if (p.status === "stopped") return { outcome: "interrupted", report: p.note || "流水线被人停掉了。" };
  return { outcome: "failed", report: `流水线停下等你：${p.note || "原因不明，去任务里看看"}` };
}

/** null = 还没结论，下一轮再看（等审批、在跑、排队、一时读不出来都走这里）。
 *  ageMs 是从发出这件事算起多久了：只用来判「丢了」，刚发出的不误报。流水线任务看整条线（pipelineOutcome） */
export async function judgeCommand(deps: CommandDeps, t: WorkTask, mutationId: string, ageMs: number): Promise<{ outcome: CommandOutcome; report: string; truncated?: boolean } | null> {
  if (t.pipeline) return pipelineOutcome(t);
  const d = await judgeCommandDetail(deps, t, mutationId, ageMs);
  if (!d) return null;
  const { window: _w, finalText: _f, ...out } = d;
  return out;
}

/** 同 judgeCommand，另外带回这条命令窗口里的消息和没截断的最后一句（流水线要读结果块和测试记录） */
export async function judgeCommandDetail(deps: CommandDeps, t: WorkTask, mutationId: string, ageMs: number): Promise<{ outcome: CommandOutcome; report: string; truncated?: boolean; window: TurnMsg[]; finalText: string } | null> {
  const session = deps.session(t);
  if (!session) return ageMs > LOST_AFTER_MS ? { outcome: "failed", report: "这个任务没有会话记录，结果带不回来。", window: [], finalText: "" } : null;
  if (deps.queued(session.id, mutationId)) return null;
  const command = deps.command(session.id, mutationId);
  if (!command) return ageMs > LOST_AFTER_MS ? { outcome: "cancelled", report: "这条没有下发（被撤回、被 /new 清掉，或任务换了引擎），不会重发，去任务里看看。", window: [], finalText: "" } : null;
  if (command.disposition === "rejected") return { outcome: "failed", report: "Runner 在接收前拒绝了这一轮，请检查原因后再发送。", window: [], finalText: "" };
  if (command.disposition === "unknown-outcome") return { ...reportFromCommand("unknown-outcome", [], command.createdAt, ""), window: [], finalText: "" };
  // 没人看的任务不会被界面轮询拉起 consume：这里主动读一次 state，让 terminal 落下来
  let state: { messages?: TurnMsg[] } | null = null;
  try { state = await deps.state(t); } catch (e) { log(`command report state [${t.id}]: ${e}`); return null; }
  const end = deps.terminal(command.commandId);
  if (!end) return null;
  const from = Date.parse(command.createdAt) || 0, to = Date.parse(end.at) || Infinity;
  const window = (state?.messages ?? []).filter((m) => { const at = Date.parse(m.ts || "") || 0; return at >= from && at <= to; });
  const finalText = window.findLast((m) => m.role === "assistant" && (m.text || "").trim())?.text ?? "";
  return { ...reportFromCommand(end.type, state?.messages ?? [], command.createdAt, end.at), window, finalText };
}

/** 原始命令证据不经过当前会话的 /new / handoff 展示截断，也不混入相邻轮次。缺payload/sequence则报不可读。 */
export async function commandMessages(root: string, commandId: string): Promise<TurnMsg[]> {
  const { RunnerCommandJournal, RunnerEventJournal, readArchivedSessionEvents } = await import("./runner/journals.ts"), { RunnerAgentStateProjector } = await import("./kernel/sessions/runner-consumer.ts"), { SessionRepository } = await import("./sessions/repository.ts");
  const command = new RunnerCommandJournal(root).find(commandId);
  if (!command) throw new Error("原命令不存在");
  const session = new SessionRepository(root).getById(command.sessionId);
  if (!session || session.providerId !== command.providerId) throw new Error("原会话身份不存在或冲突");
  const journal = new RunnerEventJournal(root), seen = new Set<string>();
  const events = [...journal.readStrict(), ...readArchivedSessionEvents(root, command.sessionId)].filter((e) => e.commandId === commandId && !seen.has(e.eventId) && !!seen.add(e.eventId)).sort((a, b) => a.sequence - b.sequence);
  const projector = new RunnerAgentStateProjector(session, (e) => { const raw = journal.readPayload(e); if (raw === undefined) throw new Error("原轮次payload缺失"); return JSON.parse(raw); }, () => command, [], 1_000_000);
  for (let i = 0; i < events.length; i++) {
    const e = events[i]; if (e.sequence !== i + 1 || e.runId !== command.runId || e.sessionId !== command.sessionId) throw new Error("原轮次证据不完整或身份冲突");
    projector.apply(e);
  }
  return projector.state().messages;
}

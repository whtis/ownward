// 决定回传（V3 P1.3）：人对一件事做的决定——从这一段重来、标记已上线、在决策卡上选了哪项、拒绝审批时说的理由、
// 对这件事补的一句——一律先记成一条 Notice，agent 下一轮开始时拼在首条消息最前面告诉它（notice-envelope.ts）。
// 借的是 DeepSeek Harness action-cards 的形：用户每次选择都被记录，并在模型的下一次请求里告知模型。
//
// 审批 / 提问的答复本身不进这里：那条已经由 ApprovalService.decide 经 Runner 的 approval-response 当场回给 agent。
//
// 持久化 data/kernel/notices.jsonl，只追加：create 一行、consume 一行、release（发送失败退回）一行，读时按 id 折叠。
// 消费语义（不许丢也不许重复，照 pipeline-runner「先落盘 run 再发」）：
//   - take 先写 consume（带 consumedBy：这轮的 commandId / 流水线 mutationId）再由调用方发；
//   - 发送被确定拒绝 → release，回到未消费，下一轮再带；结果未知 → 保持 consumed（按同一 identity 重试时
//     take 会把「已经记在这个 identity 名下的」原样再带一次，不会多也不会少）；
//   - 同一个 identity 重复 take 是幂等的：返回同一批，不另取新的。
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "fs";
import { join } from "path";
import { DATA, fmt, log } from "../../util.ts";
import { SessionRepository } from "../../sessions/repository.ts";

export type NoticeKind = "retry" | "released" | "choice" | "deny-reason" | "note";
export type NoticeSource = "web" | "lark" | "mobile" | "api" | "vertical";
export interface NoticeConsumer { commandId?: string; runId?: string; mutationId?: string }
export interface Notice {
  id: string;
  /** 这件事对应的任务；扩展的决策卡可能不挂任务（null）：照样记下，但没有 agent 可告诉 */
  taskId: string | null;
  /** 记录时解析出的会话；任务还没有会话时为 null（取的时候按 taskId 也认得出来） */
  sessionId: string | null;
  kind: NoticeKind;
  /** 给 agent 看的一句话，中文，带时间 */
  text: string;
  decisionId?: string;
  source: NoticeSource;
  createdAt: string;
  consumedAt?: string;
  consumedBy?: NoticeConsumer;
}

type NoticeLine =
  | { op: "create"; notice: Notice }
  | { op: "consume"; id: string; at: string; by: NoticeConsumer }
  | { op: "release"; id: string; at: string; why?: string };

const SOURCES: readonly NoticeSource[] = ["web", "lark", "mobile", "api", "vertical"];
export const noticeSource = (v: unknown, fallback: NoticeSource = "web"): NoticeSource => SOURCES.includes(v as NoticeSource) ? v as NoticeSource : fallback;

/** 「11-04 17:02」：按配置的时区（util.ts TZ，和日志同一个钟），不跟跑 daemon 那台机器的系统时区 */
export function noticeTime(ms: number): string {
  const [date, time] = fmt(new Date(ms), "datetime").split(" ");
  return `${date.slice(5)} ${time.slice(0, 5)}`;
}

const sameConsumer = (a: NoticeConsumer | undefined, b: NoticeConsumer) =>
  !!a && ((!!b.commandId && a.commandId === b.commandId) || (!!b.mutationId && a.mutationId === b.mutationId) || (!b.commandId && !b.mutationId && !!b.runId && a.runId === b.runId));

export interface NoticeTarget { sessionId?: string | null; taskIds?: readonly string[] }

export class NoticeService {
  readonly file: string;
  bad = 0;
  constructor(readonly dataRoot: string, private readonly now: () => number = Date.now) { this.file = join(dataRoot, "kernel", "notices.jsonl"); }

  /** 全量读 + 折叠。量很小（人点一下才一条），不做增量读 */
  private fold(): Map<string, Notice> {
    const map = new Map<string, Notice>();
    if (!existsSync(this.file)) return map;
    let bad = 0;
    for (const line of readFileSync(this.file, "utf8").split("\n")) {
      if (!line.trim()) continue;
      let v: NoticeLine; try { v = JSON.parse(line); } catch { bad++; continue; }
      if (v?.op === "create" && v.notice && typeof v.notice.id === "string") { if (!map.has(v.notice.id)) map.set(v.notice.id, { ...v.notice }); }
      else if (v?.op === "consume" && map.has(v.id)) Object.assign(map.get(v.id)!, { consumedAt: v.at, consumedBy: v.by });
      else if (v?.op === "release" && map.has(v.id)) { const n = map.get(v.id)!; delete n.consumedAt; delete n.consumedBy; }
      else bad++;
    }
    if (bad && bad !== this.bad) log(`notices.jsonl: 跳过 ${bad} 行坏记录`);
    this.bad = bad;
    return map;
  }
  /** 同步追加：返回即落盘，调用方据此才去发（先记后发） */
  private append(lines: NoticeLine[]): void {
    if (!lines.length) return;
    mkdirSync(join(this.dataRoot, "kernel"), { recursive: true });
    appendFileSync(this.file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n", { mode: 0o600 });
  }

  /** 唯一写入口。id 给了且已存在 → 原样返回那条（幂等：同一个决定点两次不记两遍） */
  record(input: { id?: string; taskId?: string | null; sessionId?: string | null; kind: NoticeKind; text: string; decisionId?: string; source?: NoticeSource }): Notice {
    const text = String(input.text ?? "").trim();
    if (!text) throw Object.assign(new Error("决定的内容不能为空"), { code: "NOTICE_TEXT_REQUIRED" });
    if (input.id) { const prior = this.fold().get(input.id); if (prior) return prior; }
    const taskId = input.taskId || null;
    let sessionId = input.sessionId || null;
    if (!sessionId && taskId) { try { sessionId = new SessionRepository(this.dataRoot).getByTaskId(taskId)?.id ?? null; } catch { sessionId = null; /* 会话表读不出：取的时候按 taskId 认 */ } }
    const notice: Notice = {
      id: input.id ?? `notice-${this.now().toString(36)}-${crypto.randomUUID().slice(0, 8)}`,
      taskId, sessionId, kind: input.kind, text: text.slice(0, 2000),
      ...(input.decisionId ? { decisionId: input.decisionId } : {}),
      source: input.source ?? "web", createdAt: new Date(this.now()).toISOString(),
    };
    this.append([{ op: "create", notice }]);
    return notice;
  }

  list(filter: { taskId?: string; sessionId?: string; consumed?: boolean } = {}): Notice[] {
    return [...this.fold().values()]
      .filter((n) => (!filter.taskId || n.taskId === filter.taskId) && (!filter.sessionId || n.sessionId === filter.sessionId) && (filter.consumed === undefined || !!n.consumedAt === filter.consumed))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }
  get(id: string): Notice | null { return this.fold().get(id) ?? null; }

  private matches(n: Notice, t: NoticeTarget): boolean {
    return (!!t.sessionId && n.sessionId === t.sessionId) || (!!n.taskId && !!t.taskIds?.includes(n.taskId));
  }

  /** 取出这个会话该带上的决定并标记消费（绑定 by）。返回：已经记在 by 名下的（重试）+ 还没人取的，按时间排 */
  takeFor(target: NoticeTarget, by: NoticeConsumer): Notice[] {
    if (!by.commandId && !by.mutationId && !by.runId) throw new Error("takeFor 必须带消费者身份（commandId / mutationId / runId）");
    const mine = [...this.fold().values()].filter((n) => this.matches(n, target)).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const again = mine.filter((n) => n.consumedAt && sameConsumer(n.consumedBy, by));
    const fresh = mine.filter((n) => !n.consumedAt);
    const at = new Date(this.now()).toISOString();
    this.append(fresh.map((n) => ({ op: "consume", id: n.id, at, by })));
    return [...again, ...fresh.map((n) => ({ ...n, consumedAt: at, consumedBy: by }))].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }
  /** brief 里的名字：按会话取 */
  takeForSession(sessionId: string, by: NoticeConsumer, taskIds: readonly string[] = []): Notice[] { return this.takeFor({ sessionId, taskIds }, by); }

  /** 发送被确定拒绝：退回未消费。只退仍记在 by 名下的（别处已经重新取走的不动） */
  release(ids: readonly string[], by: NoticeConsumer, why?: string): number {
    const map = this.fold(), at = new Date(this.now()).toISOString();
    const lines: NoticeLine[] = ids.filter((id) => { const n = map.get(id); return !!n?.consumedAt && sameConsumer(n.consumedBy, by); }).map((id) => ({ op: "release", id, at, ...(why ? { why } : {}) }));
    this.append(lines);
    return lines.length;
  }

  /** 已消费、但消费它的那轮被证明没送到 agent 手里（isLost 判）→ 退回。takeFor 之前由调用方顺手跑一次 */
  reclaim(target: NoticeTarget, isLost: (n: Notice) => boolean): number {
    const lost = [...this.fold().values()].filter((n) => n.consumedAt && n.consumedBy && this.matches(n, target) && isLost(n));
    const at = new Date(this.now()).toISOString();
    this.append(lost.map((n) => ({ op: "release", id: n.id, at, why: "lost" })));
    return lost.length;
  }
}

const services = new Map<string, NoticeService>();
/** 每个数据根一个实例（无内存状态，单例只为少 new） */
export function noticeService(dataRoot = DATA): NoticeService {
  let s = services.get(dataRoot);
  if (!s) { s = new NoticeService(dataRoot); services.set(dataRoot, s); }
  return s;
}

/** 安全版 record：产生点（流水线 / 看板 / 审批）不能因为记不下来就把人的动作本身弄失败——但必须留痕（规则 9 ②） */
export function recordNotice(input: Parameters<NoticeService["record"]>[0], dataRoot = DATA): Notice | null {
  try { return noticeService(dataRoot).record(input); }
  catch (e) { log(`notice 没记下 [${input.taskId ?? "-"} ${input.kind}]：${e instanceof Error ? e.message : e}`); return null; }
}

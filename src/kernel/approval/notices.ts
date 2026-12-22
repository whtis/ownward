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
import { join } from "path";
import { RunnerJournalBusyError } from "../../runner/durable-journal.ts";
import { NoticeIndex, type NoticeLine } from "./notices-index.ts";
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
  private readonly index: NoticeIndex;
  get bad() { return this.index.bad; }
  constructor(readonly dataRoot: string, private readonly now: () => number = Date.now) {
    this.file = join(dataRoot, "kernel", "notices.jsonl");
    this.index = new NoticeIndex(this.file);
  }

  /** 唯一写入口。id 给了且已存在 → 原样返回那条（幂等：同一个决定点两次不记两遍） */
  record(input: { id?: string; taskId?: string | null; sessionId?: string | null; kind: NoticeKind; text: string; decisionId?: string; source?: NoticeSource }): Notice {
    const text = String(input.text ?? "").trim();
    if (!text) throw Object.assign(new Error("决定的内容不能为空"), { code: "NOTICE_TEXT_REQUIRED" });
    const taskId = input.taskId || null;
    let sessionId = input.sessionId || null;
    if (!sessionId && taskId) { try { sessionId = new SessionRepository(this.dataRoot).getByTaskId(taskId)?.id ?? null; } catch { sessionId = null; /* 会话表读不出：取的时候按 taskId 认 */ } }
    return this.index.update(({ rows }) => {
      const prior = input.id !== undefined ? rows.get(input.id) : null;
      if (prior) return { value: structuredClone(prior) };
      const notice: Notice = {
        id: input.id ?? `notice-${this.now().toString(36)}-${crypto.randomUUID().slice(0, 8)}`,
        taskId, sessionId, kind: input.kind, text: text.slice(0, 2000),
        ...(input.decisionId ? { decisionId: input.decisionId } : {}),
        source: input.source ?? "web", createdAt: new Date(this.now()).toISOString(),
      };
      return { value: notice, lines: [{ op: "create", notice }] };
    });
  }

  list(filter: { taskId?: string; sessionId?: string; consumed?: boolean } = {}): Notice[] {
    const index = this.index.refresh();
    const rows = filter.taskId || filter.sessionId
      ? index.matches({ sessionId: filter.sessionId, taskIds: filter.taskId ? [filter.taskId] : [] })
      : [...index.rows.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    return structuredClone(rows.filter(n => (!filter.taskId || n.taskId === filter.taskId) && (!filter.sessionId || n.sessionId === filter.sessionId)
      && (filter.consumed === undefined || !!n.consumedAt === filter.consumed)));
  }

  get(id: string): Notice | null { return structuredClone(this.index.refresh().rows.get(id) ?? null); }

  /** 先处理原身份重试；新一轮用同一份快照判断回收、领取，合并为一次写入。 */
  takeFor(target: NoticeTarget, by: NoticeConsumer, lostIds?: (consumed: readonly Notice[]) => ReadonlySet<string>): Notice[] {
    if (!by.commandId && !by.mutationId && !by.runId) throw new Error("takeFor 必须带消费者身份（commandId / mutationId / runId）");
    let lost: LostClaims | undefined;
    return this.index.update<Notice[]>(index => {
      if (!index.hasTarget(target)) return { value: [] };
      const mine = index.matches(target);
      const claimed = mine.filter(n => n.consumedAt && n.consumedBy);
      const again = claimed.filter(n => sameConsumer(n.consumedBy, by));
      if (again.length) return { value: structuredClone(again) };
      if (lostIds && claimed.length) lost ??= lostClaims(claimed, lostIds);
      const fresh = mine.filter(n => !n.consumedAt || lost?.(n));
      if (!fresh.length) return { value: [] };
      const at = new Date(this.now()).toISOString();
      const lines: NoticeLine[] = [];
      for (const n of fresh) {
        if (n.consumedAt) lines.push({ op: "release", id: n.id, at, why: "lost" });
        lines.push({ op: "consume", id: n.id, at, by });
      }
      return { lines, value: structuredClone(fresh.map(n => ({ ...n, consumedAt: at, consumedBy: by }))) };
    });
  }

  /** 按会话领取，兼容尚未绑定会话的任务。 */
  takeForSession(sessionId: string, by: NoticeConsumer, taskIds: readonly string[] = []): Notice[] { return this.takeFor({ sessionId, taskIds }, by); }

  /** 发送被确定拒绝时，只退回仍记在 by 名下的决定。 */
  release(ids: readonly string[], by: NoticeConsumer, why?: string): number {
    if (!ids.length) return 0;
    return this.index.update(({ rows }) => {
      const at = new Date(this.now()).toISOString();
      const lines: NoticeLine[] = [];
      for (const id of new Set(ids)) {
        const n = rows.get(id);
        if (n?.consumedAt && sameConsumer(n.consumedBy, by)) lines.push({ op: "release", id, at, ...(why ? { why } : {}) });
      }
      return { value: lines.length, lines };
    });
  }

  /** 单独回收已证实未送达的决定。 */
  reclaim(target: NoticeTarget, isLost: (n: Notice) => boolean): number {
    let lost: LostClaims | undefined;
    return this.index.update(index => {
      const claimed = index.matches(target).filter(n => n.consumedAt && n.consumedBy);
      lost ??= lostClaims(claimed, rows => new Set(rows.filter(isLost).map(n => n.id)));
      const at = new Date(this.now()).toISOString();
      const lines = claimed.filter(lost).map(n => ({ op: "release" as const, id: n.id, at, why: "lost" }));
      return { value: lines.length, lines };
    });
  }
}

type LostClaims = (n: Notice) => boolean;

/** 回收依据只适用于检查时的那次消费。每行 consume 解析出独立的 by 对象；
 *  即使同一毫秒重新绑定相同 commandId，引用也会变化。重建索引时保守留待下轮重查。 */
function lostClaims(claimed: Notice[], check: (rows: readonly Notice[]) => ReadonlySet<string>): LostClaims {
  const observed = new Map(claimed.map(n => [n.id, { at: n.consumedAt, by: n.consumedBy }]));
  const lost = check(structuredClone(claimed));
  return (n) => {
    const claim = observed.get(n.id);
    return !!claim && lost.has(n.id) && n.consumedAt === claim.at && n.consumedBy === claim.by;
  };
}

const services = new Map<string, NoticeService>();
/** 每个数据根一个实例，限制常驻索引数量；淘汰后可从日志重建。 */
export function noticeService(dataRoot = DATA): NoticeService {
  let s = services.get(dataRoot);
  if (!s) s = new NoticeService(dataRoot);
  services.delete(dataRoot);
  services.set(dataRoot, s);
  if (services.size > 16) services.delete(services.keys().next().value!);
  return s;
}

/** 安全版 record：产生点（流水线 / 看板 / 审批）不能因为记不下来就把人的动作本身弄失败——但必须留痕（规则 9 ②） */
export function recordNotice(input: Parameters<NoticeService["record"]>[0], dataRoot = DATA): Notice | null {
  const svc = noticeService(dataRoot);
  for (let attempt = 1; ; attempt++) {
    try { return svc.record(input); }
    catch (e) {
      // 只有锁竞争或提交前快照失效明确没有写入。磁盘错误可能发生在追加后，不自动重放。
      if (e instanceof RunnerJournalBusyError && attempt < 4) continue;
      log(`notice 没记下 [${input.taskId ?? "-"} ${input.kind}]：${e instanceof Error ? e.message : e}`);
      return null;
    }
  }
}

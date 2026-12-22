// notices.jsonl 的进程内投影。保留原先的三种行和创建顺序，本进程写入后只折叠新增行。
// 只供 NoticeService 使用。跨服务边界前由它拷贝记录，调用方不能持有索引内部的对象。
import { createHash, type Hash } from "crypto";
import { appendFileSync, closeSync, fstatSync, openSync, readSync, type BigIntStats } from "fs";
import { fsyncSync } from "../../fs-durable.ts";
import { RunnerJournalBusyError, withRunnerFileLock } from "../../runner/durable-journal.ts";
import { log } from "../../util.ts";
import type { Notice, NoticeConsumer, NoticeTarget } from "./notices.ts";

export type NoticeLine =
  | { op: "create"; notice: Notice }
  | { op: "consume"; id: string; at: string; by: NoticeConsumer }
  | { op: "release"; id: string; at: string; why?: string };

function readBytes(fd: number, offset: number, size: number): Buffer {
  const bytes = Buffer.allocUnsafe(size);
  for (let n = 0; n < size; ) {
    const got = readSync(fd, bytes, n, size - n, offset + n);
    if (got <= 0) throw new Error("notices.jsonl 快照短读取");
    n += got;
  }
  return bytes;
}

class Projection {
  readonly rows = new Map<string, Notice>();
  private readonly tasks = new Map<string, number[]>();
  private readonly sessions = new Map<string, number[]>();
  private readonly ordered: Notice[] = [];
  bad = 0;

  private add(index: Map<string, number[]>, id: string | null, pos: number) {
    if (!id) return;
    const bucket = index.get(id);
    if (bucket) bucket.push(pos);
    else index.set(id, [pos]);
  }

  hasTarget(t: NoticeTarget) {
    return (!!t.sessionId && this.sessions.has(t.sessionId)) || !!t.taskIds?.some(id => this.tasks.has(id));
  }

  matches(t: NoticeTarget): Notice[] {
    const positions = new Set(t.sessionId ? this.sessions.get(t.sessionId) : undefined);
    for (const id of t.taskIds ?? []) for (const p of this.tasks.get(id) ?? []) positions.add(p);
    // 相同毫秒内按创建先后，不能让 session 和 task 的查询次序影响投递顺序。
    return [...positions].sort((a, b) => this.ordered[a].createdAt.localeCompare(this.ordered[b].createdAt) || a - b)
      .map(p => this.ordered[p]);
  }

  fold(bytes: Buffer) {
    for (const line of bytes.toString("utf8").split("\n")) {
      if (!line.trim()) continue;
      let v: NoticeLine;
      try { v = JSON.parse(line); } catch { this.bad++; continue; }
      if (v?.op === "create" && typeof v.notice?.id === "string" && typeof v.notice.createdAt === "string" && typeof v.notice.text === "string") {
        const n = v.notice;
        if (this.rows.has(n.id)) continue;
        this.rows.set(n.id, n);
        this.add(this.tasks, n.taskId, this.ordered.length);
        this.add(this.sessions, n.sessionId, this.ordered.length);
        this.ordered.push(n);
      } else if (v?.op === "consume" && this.rows.has(v.id) && typeof v.at === "string" && v.at && (v.by?.commandId || v.by?.mutationId || v.by?.runId)) {
        const n = this.rows.get(v.id)!;
        n.consumedAt = v.at;
        n.consumedBy = v.by;
      } else if (v?.op === "release" && this.rows.has(v.id)) {
        const n = this.rows.get(v.id)!;
        delete n.consumedAt;
        delete n.consumedBy;
      } else this.bad++;
    }
  }
}

function sameFile(a: BigIntStats, b: BigIntStats) {
  return a.dev === b.dev && a.ino === b.ino;
}

function unchanged(a: BigIntStats, b: BigIntStats) {
  return sameFile(a, b) && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

export class NoticeIndex {
  private view = new Projection();
  private last?: { stat: BigIntStats; hash: Hash; endsMidLine: boolean };
  constructor(readonly file: string) {}
  get bad() { return this.view.bad; }

  refresh(): Projection {
    let fd: number;
    try { fd = openSync(this.file, "r"); }
    catch (err: any) {
      if (err.code !== "ENOENT") throw err;
      if (this.last) { this.last = undefined; this.view = new Projection(); }
      return this.view;
    }
    try {
      // 文件身份、长度和内容从同一 fd 获取。读到的字节范围固定，新追加留给下次。
      const stat = fstatSync(fd, { bigint: true }), prev = this.last;
      if (prev && unchanged(prev.stat, stat) && stat.ino !== 0n && process.platform !== "win32") return this.view;

      // 其他进程的写入可能是截断、等长改写甚至先改中间再加长。只有已读前缀逐字节
      // 校验一致且停在整行边界时才增量折叠。半个 UTF-8 字符也会从原始字节重新解析。
      const bytes = readBytes(fd, 0, Number(stat.size));
      const prefix = prev && sameFile(stat, prev.stat) && !prev.endsMidLine && stat.size >= prev.stat.size
        ? Number(prev.stat.size) : 0;
      const hash = createHash("sha256").update(bytes.subarray(0, prefix));
      const extend = prefix > 0 && hash.copy().digest().equals(prev!.hash.copy().digest());
      const view = extend ? this.view : new Projection(), priorBad = this.view.bad;
      view.fold(extend ? bytes.subarray(prefix) : bytes);
      this.last = { stat, hash: hash.update(bytes.subarray(prefix)), endsMidLine: !!bytes.length && bytes.at(-1) !== 10 };
      this.view = view;
      if (view.bad && priorBad !== view.bad) log(`notices.jsonl: 跳过 ${view.bad} 行坏记录`);
      return view;
    } finally { closeSync(fd); }
  }

  /** 冷建索引、读取 runs、筛选和序列化都在锁外。锁内只核对原快照并追加；
   *  遇到竞争先解锁，在新投影上重新判断，避免阻塞其他进程记入人工决定。 */
  update<T>(plan: (view: Projection) => { value: T; lines?: NoticeLine[] }): T {
    for (let i = 0; i < 16; i++) {
      const view = this.refresh(), prev = this.last;
      const { value, lines } = plan(view);
      if (!lines?.length) return value;
      // 旧版没有结尾换行的完整 JSON 仍可见；坏尾与新增决定之间补换行，防止粘连。
      const bytes = Buffer.from((prev?.endsMidLine ? "\n" : "") + lines.map(l => JSON.stringify(l)).join("\n") + "\n");
      const stat = withRunnerFileLock(this.file, () => {
        const fd = openSync(this.file, "a", 0o600);
        try {
          const before = fstatSync(fd, { bigint: true });
          if (prev ? !unchanged(prev.stat, before) : before.size !== 0n) return null;
          appendFileSync(fd, bytes);
          fsyncSync(fd);
          const after = fstatSync(fd, { bigint: true });
          if (!sameFile(before, after) || after.size !== before.size + BigInt(bytes.length)) {
            throw new Error("notices.jsonl 追加长度不符");
          }
          return after;
        } finally { closeSync(fd); }
      });
      if (!stat) continue;
      view.fold(bytes);
      this.last = { stat, hash: (prev?.hash ?? createHash("sha256")).update(bytes), endsMidLine: false };
      return value;
    }
    throw new RunnerJournalBusyError("notices.jsonl 多次发生并发更新，请稍后重试");
  }
}

// Decision 的持久化：data/kernel/decisions.jsonl，只追加，每行一条 Decision 的完整快照，读的时候按 id 折叠。
//
// 为什么不从 Runner journal 投影（approval-sweep 的 classifyApprovals 已经能分 pending / resolved）：
//   journal 只知道「有人答了 allow / deny」，不知道是策略、规则、档位还是人答的，也没有策略的 why；
//   更要紧的是「策略先于可见」需要一个持久的「已判过、要问人」标记——journal 里没有这一位，
//   投影只能把每条刚到的请求都当成待批准，列表就会先闪一下再消失（V2 的老毛病）。
//   journal 仍是「这条请求还在不在等」的事实来源（turn 结束、别处答过由 sweep 对账收敛），Decision 只记 Kernel 的判断和结局。
// 重启不丢：pending 那一行写盘后才对外可见，daemon 重启读回来照样是 pending。
import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readSync, renameSync, statSync, writeFileSync } from "fs";
import { join } from "path";
import { log } from "../../util.ts";
import { foldDecisions, withRememberLimit, type Decision, type DecisionInput } from "./decision.ts";

/** 超过这个大小在 sweep 里压实：只留 pending 与最近 7 天收敛的（审计另有 approval-audit.jsonl，不靠这里） */
const COMPACT_BYTES = 16 * 1024 * 1024, KEEP_SETTLED_MS = 7 * 24 * 3600_000;

export class DecisionStore {
  readonly file: string;
  private map = new Map<string, Decision>();
  private offset = 0; private ino = -1; private carry: Buffer = Buffer.alloc(0);
  /** 每会话一个修订号：会话投影的签名带上它，Decision 变了侧栏索引才会重写这一行 */
  private rev = new Map<string, number>();
  private byRequest = new Map<string, string>();   // `${sessionId}\0${requestId}` → id
  private byRunRequest = new Map<string, string>(); // `${sessionId}\0${runId}\0${requestId}` → id
  bad = 0;
  constructor(readonly dataRoot: string) { this.file = join(dataRoot, "kernel", "decisions.jsonl"); }

  /** 增量读：只读上次之后追加的字节；文件被换掉（压实 / 删除）就从头读 */
  private refresh(): void {
    let fd: number; try { fd = openSync(this.file, "r"); } catch { if (this.offset) this.reset(); return; }
    try {
      // 指纹和长度都从同一个 fd 取：stat 与 open 之间文件被压实换掉也不会读错位
      const st = fstatSync(fd);
      if (st.ino !== this.ino || st.size < this.offset) this.reset(st.ino);
      if (st.size === this.offset) return;
      const size = st.size, buf = Buffer.alloc(size - this.offset);
      readSync(fd, buf, 0, buf.length, this.offset);
      this.offset = size;
      // 按字节切：半行（另一个写者还没写完）以 Buffer 留到下次。先解码再切会把截在半个 UTF-8 字符上的中文解成乱码，
      // 下次拼回去也修不好——这一行就成了坏行（评审第 13 条）
      const all = this.carry.length ? Buffer.concat([this.carry, buf]) : buf, cut = all.lastIndexOf(0x0a);
      this.carry = cut < 0 ? all : all.subarray(cut + 1);
      const lines = cut < 0 ? [] : all.subarray(0, cut).toString("utf8").split("\n");
      let bad = 0;
      for (const line of lines) {
        let id: unknown; try { id = JSON.parse(line)?.id; } catch { /* 坏行由 fold 计数 */ }
        const prev = typeof id === "string" ? this.map.get(id) : undefined;
        bad += foldDecisions([line], this.map).bad;
        const next = typeof id === "string" ? this.map.get(id) : undefined;
        if (next && next !== prev) this.touch(next);
      }
      if (bad) { this.bad += bad; log(`decisions.jsonl: 跳过 ${bad} 行坏记录`); }
    } finally { closeSync(fd); }
  }
  private reset(ino = -1): void { this.map.clear(); this.rev.clear(); this.byRequest.clear(); this.byRunRequest.clear(); this.offset = 0; this.carry = Buffer.alloc(0); this.ino = ino; }
  private touch(d: Decision): void {
    this.rev.set(d.sessionId, (this.rev.get(d.sessionId) ?? 0) + 1);
    const reqKey = `${d.sessionId}\0${d.requestId}`;
    const curId = this.byRequest.get(reqKey);
    const cur = curId ? this.map.get(curId) : undefined;
    if (!cur || cur.id === d.id || d.state === "pending" || (cur.state !== "pending" && d.requestedAt >= cur.requestedAt)) {
      this.byRequest.set(reqKey, d.id);
    }
    if (d.runId) this.byRunRequest.set(`${d.sessionId}\0${d.runId}\0${d.requestId}`, d.id);
  }

  get(id: string): Decision | null { this.refresh(); const d = this.map.get(id); return d ? structuredClone(d) : null; }
  byRequestId(sessionId: string, requestId: string, runId?: string): Decision | null {
    this.refresh();
    if (runId) {
      const exact = this.byRunRequest.get(`${sessionId}\0${runId}\0${requestId}`);
      if (exact) return this.get(exact);
      const fallbackId = this.byRequest.get(`${sessionId}\0${requestId}`);
      const fallback = fallbackId ? this.get(fallbackId) : null;
      return fallback && (!fallback.runId || fallback.runId === runId) ? fallback : null;
    }
    const id = this.byRequest.get(`${sessionId}\0${requestId}`);
    return id ? this.get(id) : null;
  }
  list(): Decision[] { this.refresh(); return [...this.map.values()].map((d) => structuredClone(d)); }
  revision(sessionId: string): number { this.refresh(); return this.rev.get(sessionId) ?? 0; }

  /** 追加一行并立即可读。同步写：返回即落盘（appendFileSync），调用方据此才对外广播 */
  append(input: DecisionInput): Decision {
    const d = withRememberLimit(input);
    mkdirSync(join(this.dataRoot, "kernel"), { recursive: true });
    this.refresh();
    // 上一个写者崩在半行：先补一个换行，否则这一行会和那半行粘成一条坏记录，连带丢掉这次的 Decision
    appendFileSync(this.file, (this.endsMidLine() ? "\n" : "") + JSON.stringify(d) + "\n", { mode: 0o600 });
    this.refresh();
    return structuredClone(this.map.get(d.id) ?? d);
  }

  private endsMidLine(): boolean {
    let fd: number; try { fd = openSync(this.file, "r"); } catch { return false; }
    try { const size = fstatSync(fd).size; if (!size) return false; const b = Buffer.alloc(1); readSync(fd, b, 0, 1, size - 1); return b[0] !== 0x0a; }
    finally { closeSync(fd); }
  }

  /** 压实：文件过大时只留 pending + 最近 7 天收敛的，原子替换 */
  /** stillWaiting：journal 里仍在等的请求（`${sessionId}\0${requestId}`）——它们的 Decision 不管多旧都留着 */
  compact(now = Date.now(), stillWaiting: ReadonlySet<string> = new Set(), minBytes = COMPACT_BYTES): boolean {
    let size = 0; try { size = statSync(this.file).size; } catch { return false; }
    if (size < minBytes) return false;
    this.refresh();
    const keep = [...this.map.values()].filter((d) => d.state === "pending" || d.kind === "signoff" || stillWaiting.has(`${d.sessionId}\0${d.requestId}`) || now - (Date.parse(d.outcome?.at ?? d.requestedAt) || 0) < KEEP_SETTLED_MS);
    const tmp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(tmp, keep.map((d) => JSON.stringify(d)).join("\n") + (keep.length ? "\n" : ""), { mode: 0o600 });
    renameSync(tmp, this.file);
    log(`decisions.jsonl 压实：${this.map.size} → ${keep.length} 条`);
    this.reset(); this.refresh();
    return true;
  }
  exists(): boolean { return existsSync(this.file); }
}

const stores = new Map<string, DecisionStore>();
/** 每个数据根一个实例：同进程里多处读写共享同一份折叠结果 */
export function decisionStore(dataRoot: string): DecisionStore {
  let s = stores.get(dataRoot);
  if (!s) { s = new DecisionStore(dataRoot); stores.set(dataRoot, s); }
  return s;
}
